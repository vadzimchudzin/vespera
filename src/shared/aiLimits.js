"use strict";

const MAX_PROVIDER_TIMEOUT_MS = 120_000;

// OpenRouter recommendation loads pricing before requesting advice. Each provider
// request has its own configured deadline; leave time for IPC and storage as well.
function remoteAiCommandTimeoutMs(method) {
  if (method === "aiRecommend") return 2 * MAX_PROVIDER_TIMEOUT_MS + 5_000;
  if (method === "aiModels") return MAX_PROVIDER_TIMEOUT_MS + 5_000;
  return null;
}

module.exports = { MAX_PROVIDER_TIMEOUT_MS, remoteAiCommandTimeoutMs };
