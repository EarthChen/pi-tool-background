import assert from 'node:assert/strict';
import {test, type TestContext} from 'node:test';

import type {ExtensionAPI, SessionEntry} from '@earendil-works/pi-coding-agent';
import type {Component} from '@earendil-works/pi-tui';

import {createRenderers} from '../../app/ui/render.ts';
import {theme} from '../helpers.ts';

const text = (view: Component | undefined, width = 80): string => {
  assert.ok(view);
  view.invalidate();
  return view.render(width).join('\n').trim();
};

const message = {
  role: 'assistant',
  content: [
    {type: 'text', text: 'intro'},
    {type: 'toolCall', name: 'other'},
    ...['a', 'b'].map(id => ({
      type: 'toolCall',
      id,
      name: 'bg_run',
      arguments: {command: `echo ${id}`},
    })),
  ],
};

const results = ['a', 'b'].map((toolCallId, i) => ({
  role: 'toolResult',
  toolCallId,
  toolName: 'bg_run',
  isError: false,
  details: {id: `bg${i + 1}`, log: `${toolCallId}.log`, action: 'Started'},
}));

type Tool = ReturnType<ReturnType<typeof createRenderers>['tool']>;

const renderer = (
  t: TestContext,
): {
  render: ReturnType<typeof createRenderers>;
  tool: Tool;
  ctx: Parameters<NonNullable<Tool['renderCall']>>[2];
  emit: (key: string, event: object) => void;
  call: () => string;
} => {
  const on = t.mock.fn();

  const render = createRenderers({
    on,
    registerMessageRenderer: t.mock.fn(),
  } as unknown as ExtensionAPI);

  const tool = render.tool('bg_run');

  const emit = (key: string, event: object): void =>
    on.mock.calls.find(c => c.arguments[0] === key)?.arguments[1](event);

  const ctx = {
    toolCallId: 'a',
    invalidate: t.mock.fn(),
    expanded: false,
    isError: false,
    isPartial: false,
    outputPad: 1,
  } as unknown as Parameters<NonNullable<typeof tool.renderCall>>[2];

  const call = (): string => text(tool.renderCall?.({}, theme, ctx));

  return {render, tool, ctx, emit, call};
};

test('shows a placeholder for an incomplete streaming call', t => {
  const {tool, ctx, emit} = renderer(t);
  emit('message_end', {message: {role: 'toolResult', toolCallId: 'unrelated'}});

  emit('message_update', {
    message: {role: 'assistant', content: [{type: 'toolCall', name: 'bg_run', id: 'a'}]},
  });

  t.mock.method(theme, 'fg', (color: string, value: string) =>
    color === 'dim' ? `[${value}]` : value,
  );

  assert.equal(text(tool.renderCall?.({}, theme, ctx)), '$ […]');
});

test('groups two streaming calls under the first card', t => {
  const {tool, ctx, emit, call} = renderer(t);
  emit('message_update', {message});

  emit('message_end', {message});

  assert.match(call(), /2 jobs starting/u);
  assert.equal(text(tool.renderCall?.({}, theme, {...ctx, toolCallId: 'b'})), '');

  assert.equal(
    text(
      tool.renderResult?.(
        {content: [], details: {}},
        {expanded: false, isPartial: false},
        theme,
        ctx,
      ),
    ),
    '',
  );
});

test('updates the group after both jobs start', t => {
  const {emit, call} = renderer(t);
  emit('message_update', {message});
  emit('message_end', {message});

  for (const result of results) {
    emit('tool_execution_end', {...result, result});
    emit('message_end', {message: result});
  }

  assert.match(call(), /2 jobs started/u);
});

test('restores historical job IDs from the branch', t => {
  const {render, call} = renderer(t);

  render.restore([
    {type: 'message', message},
    ...results.map(m => ({type: 'message', message: m})),
    {type: 'custom_message'},
  ] as SessionEntry[]);

  assert.match(call(), /BG:1/u);
});

test('refreshes a restored group with a skipped job', t => {
  const {render, emit, call} = renderer(t);

  render.restore([
    {type: 'message', message},
    ...results.map(m => ({type: 'message', message: m})),
    {type: 'custom_message'},
  ] as SessionEntry[]);

  emit('message_end', {
    message: {...results[1], details: {id: 'bg2', log: 'b.log', action: null}},
  });

  assert.doesNotMatch(call(), /jobs started/u);

  emit('message_end', {
    message: {
      ...results[1],
      details: {id: 'bg3', log: 'c.log', action: 'Skipped', reason: 'skipped: #1 exit 1'},
    },
  });

  assert.match(call(), /skipped/u);
});

test('falls back to the command for an aborted turn', t => {
  const {emit, call} = renderer(t);
  emit('message_update', {message});
  emit('message_end', {message});

  emit('message_end', {message: {...message, stopReason: 'aborted'}});

  assert.match(call(), /\$/u);
});

test('restores a placeholder for a call without a result', t => {
  const {render, emit, call} = renderer(t);
  emit('message_end', {message: {role: 'user'}});

  render.restore([{type: 'message', message}] as SessionEntry[]);

  assert.equal(call(), '$ …');
});

const completion = (
  t: TestContext,
): ((data: object, expanded?: boolean, width?: number) => string) => {
  const registerMessageRenderer = t.mock.fn();

  createRenderers({
    on: t.mock.fn(),
    registerMessageRenderer,
  } as unknown as ExtensionAPI);

  const render = registerMessageRenderer.mock.calls[0]?.arguments[1];

  return (data, expanded = false, width = 80) =>
    text(render(data, {expanded, outputPad: 1}, theme), width);
};

const rows = ['success', 'success', 'error', 'warning', 'stopped', 'skipped'].map((kind, i) => ({
  kind,
  name: 'a very long task name',
  id: `#${i}`,
  status: 'exit 0 · 1s',
  last: 'tail',
}));

test('labels a notification without details', t => {
  const show = completion(t);

  assert.match(show({}, true), /BG/u);
});

test('shows the silence warning for an individual job', t => {
  const show = completion(t);
  const short = {details: {rows: [{kind: 'warning', name: 'job', status: 'silent', id: 'bg1'}]}};

  assert.match(show(short), /silent/u);
});

test('shows the ID for an unnamed job in a group', t => {
  const show = completion(t);
  const unnamed = {kind: 'success', id: 'bg1', status: 'exit 0'};
  const group = {details: {rows: [unnamed, rows[1]]}};

  assert.match(show(group), /BG:1\s+…/u);
});

test('expands grouped completion summaries into the full notification', t => {
  const show = completion(t);
  const data = {details: {rows}, content: 'complete output'};

  assert.match(show(data, false, 24), /jobs completed/u);
  assert.match(show(data, true), /complete output/u);
});

for (const count of [1, 2]) {
  test(`only job IDs are bold in a completion card with ${count} job(s)`, t => {
    t.mock.method(theme, 'bold', (value: string) => `[${value}]`);
    const show = completion(t);
    const jobs = rows.slice(0, count);

    const card = show({details: {rows: jobs}});

    assert.match(card, /\[BG:0\] a very long task name/u);
  });
}

test('labels an individual successful job as done', t => {
  const show = completion(t);

  assert.match(show({details: {rows: rows.slice(0, 1)}}), /done/u);
});

const cases = [
  ['bg_run', {id: 'bg1', log: 'a.log', action: 'Started'}, 'BG:1 · started'],
  [
    'bg_run',
    {id: 'bg1', log: 'a.log', action: 'Queued', reason: 'waiting for #2'},
    'BG:1 · waiting for BG:2',
  ],
  ['bg_run', {id: 'bg1', log: 'a.log', action: null}, 'answer'],
  ['bg_kill', {brief: 'Stopped'}, 'stopped'],
  ['bg_kill', {}, 'answer'],
  ['bg_status', {brief: '1 running · 1 total'}, '1 running · 1 total'],
] as const;

for (const [name, details, expected] of cases) {
  test(`renders ${name} with ${expected}`, t => {
    const registerMessageRenderer = t.mock.fn();

    const render = createRenderers({
      on: t.mock.fn(),
      registerMessageRenderer,
    } as unknown as ExtensionAPI);

    const tool = render.tool(name);

    for (const expanded of [true, false]) {
      const ctx = {
        toolCallId: 'x',
        isError: false,
        expanded,
        outputPad: 1,
        isPartial: false,
      } as Parameters<NonNullable<typeof tool.renderCall>>[2];

      const label = text(
        tool.renderCall?.({command: 'echo hi', cwd: 'work', id: 'bg1'}, theme, ctx),
      );

      assert.match(label, name === 'bg_run' ? /echo hi/u : /BG:1/u);

      if (name === 'bg_status') {
        assert.match(text(tool.renderCall?.(undefined, theme, ctx)), /BG/u);
      }

      if (expanded) {
        assert.match(label, /work/u);
      }

      const rendered = text(
        tool.renderResult?.(
          {content: [{type: 'text', text: 'answer'}], details},
          {expanded, isPartial: false},
          theme,
          ctx,
        ),
      );

      assert.equal(rendered, expanded ? 'answer' : expected);
    }
  });
}
