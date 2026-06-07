const test = require("node:test");
const assert = require("node:assert/strict");

const { classifyPrompt, detectApprovalPrompt, fingerprintPrompt } = require("../../scripts/remote-approver/policy");

test("remote approver policy detects Claude approval prompts", () => {
  const result = detectApprovalPrompt("Some output\nDo you want to proceed?");
  assert.ok(result);
  assert.match(result.excerpt, /proceed/i);
});

test("remote approver policy asks for manual approval for non-dangerous prompts", () => {
  const result = classifyPrompt("Allow this command?\nnpm test\nWant to proceed?");
  assert.equal(result.detected, true);
  assert.equal(result.action, "ask");
  assert.equal(result.risk, "manual");
});

test("remote approver policy blocks file deletion", () => {
  const result = classifyPrompt("Allow this command?\nrm -rf data\nWant to proceed?");
  assert.equal(result.detected, true);
  assert.equal(result.action, "block");
  assert.ok(result.reasons.includes("file_or_folder_deletion"));
});

test("remote approver policy blocks git push to base branches", () => {
  const result = classifyPrompt("Allow this command?\ngit push origin main\nWant to proceed?");
  assert.equal(result.action, "block");
  assert.ok(result.reasons.includes("push_to_base_branch"));
});

test("remote approver policy fingerprints stable prompt excerpts", () => {
  assert.equal(fingerprintPrompt("Allow this command?\nnpm test"), fingerprintPrompt("Allow this command?\nnpm test"));
  assert.notEqual(
    fingerprintPrompt("Allow this command?\nnpm test"),
    fingerprintPrompt("Allow this command?\nrm -rf data")
  );
});
