import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import vm from "node:vm";
import { build } from "esbuild";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

// Render the actual Decision tab, including its shared review component, with
// browser-only effects disabled by React's server renderer. This also catches
// missing props and undefined identifiers which a Vite build cannot detect.
const sourcePath = fileURLToPath(
  new URL("../src/pages/AdminDashboard.jsx", import.meta.url),
);
const source = await fs.readFile(sourcePath, "utf8");
const bundle = await build({
  stdin: {
    contents: source + "\nexport { DecisionTab };",
    resolveDir: path.dirname(sourcePath),
    loader: "jsx",
  },
  bundle: true,
  write: false,
  platform: "node",
  format: "cjs",
  jsx: "automatic",
  external: ["react", "react-dom", "socket.io-client"],
  define: { "import.meta.env": JSON.stringify({ BASE_URL: "/admin/" }) },
  loader: { ".png": "dataurl", ".css": "empty" },
  logLevel: "silent",
});
const compiledModule = { exports: {} };
vm.runInNewContext(bundle.outputFiles[0].text, {
  exports: compiledModule.exports,
  module: compiledModule,
  require: createRequire(import.meta.url),
  console,
  URLSearchParams,
  URL,
  setTimeout,
  clearTimeout,
  window: { location: { search: "?run=fixture", origin: "http://fixture" } },
  localStorage: { getItem: () => null },
});
const noop = () => {};
const props = {
  decision: {
    current_phase: "gathering",
    global_question: "Improve the square?",
    settings: {},
    phase1: { completed: 8, total: 8 },
    deliberation_questions: [],
  },
  globalQuestion: "Improve the square?",
  decisionContext: "Study fixture",
  generalDescription: "Welcome",
  deliberationQuestions: [],
  generalQuestionAnswers: [],
  chat: [],
  rooms: [],
  token: "fixture",
  setGlobalQuestion: noop,
  setDecisionContext: noop,
  setGeneralDescription: noop,
  setDeliberationQuestions: noop,
  setGeneralQuestionAnswers: noop,
  sendMessage: noop,
  updateSetting: noop,
  updateSettings: noop,
  setCurrentSettingsAsDefault: noop,
  resetSettingsToDefault: noop,
  allocationError: "",
  allocationBusy: false,
  onApplyTopicChoices: noop,
};
const review = {
  revision: "fixture",
  status: "awaiting_admin",
  pendingTopics: ["Access", "Funding"],
  omittedTopics: [],
  automaticallyAssignedTopics: [],
  groups: [
    { participantCount: 4, topics: ["Trees"] },
    { participantCount: 4, topics: ["Trees"] },
  ],
};
const render = (patch = {}) =>
  renderToStaticMarkup(
    React.createElement(compiledModule.exports.DecisionTab, {
      ...props,
      ...patch,
    }),
  );
test("Full Decision tab renders the actual pending admin choices with explicit selection required", () => {
  const html = render({
    decision: { ...props.decision, topic_allocation: review },
  });
  assert.match(html, /Action needed: unselected topics/);
  assert.match(html, /Action for Access/);
  assert.match(html, /Action for Funding/);
  assert.match(html, /Assign to a group/);
  assert.match(html, /Omit from this run/);
  assert.match(
    html,
    /<button[^>]*disabled[^>]*>Apply choices &amp; start groups/,
  );
});
test("published allocation renders saved omissions and group sizes without the decision form", () => {
  const html = render({
    decision: {
      ...props.decision,
      topic_allocation: {
        ...review,
        status: "published",
        pendingTopics: [],
        omittedTopics: ["Funding"],
      },
    },
  });
  assert.match(html, /Omitted by the admin/);
  assert.match(html, /Group 1/);
  assert.match(html, /4 participant/);
  assert.doesNotMatch(html, /Apply choices &amp; start groups/);
});
test("the existing Full Decision tab still renders before an allocation review exists", () => {
  assert.match(render(), /Decision Process/);
  assert.doesNotMatch(render(), /Action needed: unselected topics/);
});
