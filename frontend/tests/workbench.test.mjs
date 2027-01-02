import assert from "node:assert/strict";
import test from "node:test";
import { acceptsSuggestion, latestWorkChange } from "../features/workspace/work-reference.ts";

for (const kind of ["audio", "image", "video", "future"]) {
  test(`${kind}：迟到、重复和跨作品事件不能覆盖最新更改`, () => {
    const event = (version, work_id = "a", type = kind, status = "completed") =>
      ({ status, work_change: { kind: type, work_id, version } });
    const messages = [{ tool_events: [event(4), event(4), event(9, "b")] },
      { tool_events: [event(3), event(5, "a", "other"), event(6, "a", kind, "error")] }];
    assert.equal(latestWorkChange({ kind, id: "a" }, messages).version, 4);
    assert.equal(latestWorkChange({ kind, id: "b" }, messages).version, 9);
    assert.equal(latestWorkChange({ kind, id: "c" }, messages), undefined);
  });
  test(`${kind}：草稿只接受同一快照的文本建议`, () => {
    const draft = { kind, draft_id: "abc", version: 5 };
    const suggestion = { ...draft, text: "文本" };
    assert.equal(acceptsSuggestion(draft, suggestion), true);
    for (const change of [{ kind: "other" }, { draft_id: "another" }, { version: 4 }, { text: " " }]) {
      assert.equal(acceptsSuggestion(draft, { ...suggestion, ...change }), false);
    }
  });
}
