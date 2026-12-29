import {
  createBashToolDefinition,
  createLocalBashOperations,
  type BashToolDetails,
  type ExtensionAPI,
} from '@earendil-works/pi-coding-agent';
import type {KeyId} from '@earendil-works/pi-tui';

import {adopt, capture, displayId, type Job, type State} from './jobs.ts';
import {asError} from './logs.ts';

export const installHandoff = (pi: ExtensionAPI, current: () => State): void => {
  const key = process.env['PI_BG_SHORTCUT'];

  if (!key || !/^ctrl\+[a-z]$/u.test(key)) {
    return;
  }

  const pending = new Set<() => void>();

  pi.registerShortcut(key as KeyId, {
    description: 'Move the running bash command to the background',
    handler(ctx) {
      const [move] = pending;

      if (pending.size !== 1 || !move) {
        ctx.ui.notify('Expected one running foreground bash command.', 'warning');
        return;
      }

      try {
        move();
      } catch (err) {
        ctx.ui.notify(`Cannot background bash: ${asError(err).message}`, 'error');
      }
    },
  });

  pi.on('session_start', (_, ctx) => {
    if (ctx.mode !== 'tui' || !pi.getActiveTools().includes('bash')) {
      return;
    }

    const bash = pi.getAllTools().find(tool => tool.name === 'bash');

    // Pi also labels SDK baseToolsOverride entries builtin:bash, but synthesizes
    // those definitions without the built-in tool’s prompt metadata.
    if (bash?.sourceInfo.path !== 'builtin:bash' || !bash.promptGuidelines?.length) {
      return;
    }

    pi.registerTool({
      ...createBashToolDefinition(ctx.cwd),
      async execute(id, args, signal, update, context) {
        const state = current();
        const settings = pi.getSettings();
        const local = createLocalBashOperations(settings);
        let job: Job | undefined;

        const tool = createBashToolDefinition(context.cwd, {
          ...(settings.shellCommandPrefix && {commandPrefix: settings.shellCommandPrefix}),
          operations: {
            async exec(command, cwd, options) {
              // Nested calls (e.g. codemode) need the actual structured shell result.
              if (id.includes('/') || signal?.aborted) {
                return local.exec(command, cwd, options);
              }

              const controller = new AbortController();
              const cancel = (): void => controller.abort(signal?.reason);
              signal?.addEventListener('abort', cancel, {once: true});
              let output = options.onData;
              const started = Date.now();

              const running = local.exec(command, cwd, {
                ...options,
                signal: controller.signal,
                onData: data => output(data),
              });

              const moved = Promise.withResolvers<never>();

              const move = (): void => {
                if (!state.changed || controller.signal.aborted) {
                  return;
                }

                job = adopt(state, args.command, started, controller, running);
                output = capture(job);
                pending.delete(move);
                signal?.removeEventListener('abort', cancel);
                // Let Pi flush and close its foreground output without inventing an exit code.
                moved.reject(new Error('Moved to background'));
              };

              pending.add(move);

              try {
                return await Promise.race([running, moved.promise]);
              } finally {
                pending.delete(move);
                signal?.removeEventListener('abort', cancel);
              }
            },
          },
        });

        try {
          return await tool.execute(id, args, signal, update, context);
        } catch (err) {
          if (!job) {
            throw err;
          }

          const text = `Moved to background ${displayId(job.id)}; log: ${job.log.path}. Earlier output is not in the log.`;

          const details: BashToolDetails & {id: string; log: string} = {
            id: job.id,
            log: job.log.path,
          };

          return {content: [{type: 'text', text}], details};
        }
      },
    });
  });
};
