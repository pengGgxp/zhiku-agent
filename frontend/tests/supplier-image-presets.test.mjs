import test from "node:test";
import assert from "node:assert/strict";
import { emptyImageConfig } from "../features/models/model-types.ts";
import { applyImagePreset, detachImagePreset, matchImagePreset, missingSpecs, withImageDefaults } from "../features/models/providers/supplier-image-presets.ts";

const preset = { id: "gpt-image-1", revision: 1, operations: ["generate", "edit"], protocols: ["openai_images", "responses"],
  max_count: 4, max_references: 3, sizes: [{ value: "1536x1024", ratio: "3:2" }, { value: "1024x1024", ratio: "1:1" }],
  qualities: [{ value: "high" }, { value: "low" }] };

test("预设精确匹配上游别名与协议，未知名称不猜", () => {
  const match = (id, protocol = "openai_images") => matchImagePreset([preset], [id], protocol, ["generate"]);
  assert.equal(match("openai/gpt-image-1.5"), preset);
  assert.equal(match("gpt-image-1-mini", "responses"), preset);
  assert.equal(match("gpt-image-1-custom"), null);
  assert.equal(match("gpt-image-1", "gemini"), null);
});

test("两种操作默认只用方形基础档，批选补齐缺失组合且不改旧配置", () => {
  const config = applyImagePreset({ ...emptyImageConfig, generate: true, edit: true }, preset);
  assert.deepEqual(config.specs.map(s => [s.operation, s.size, s.quality]), [["generate", "1024x1024", "low"], ["edit", "1024x1024", "low"]]);
  const diagonal = withImageDefaults(config, [...config.specs, ...missingSpecs(config, "generate", ["1536x1024"], ["high"])]);
  const extra = missingSpecs(diagonal, "generate", ["1024x1024", "1536x1024"], ["low", "high"]);
  assert.deepEqual(extra.map(s => [s.size, s.quality]), [["1024x1024", "high"], ["1536x1024", "low"]]);
  assert.deepEqual(detachImagePreset(diagonal).specs, diagonal.specs);
  assert.deepEqual(emptyImageConfig.specs, []);
});
