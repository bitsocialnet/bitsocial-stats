import Logger, { createLogger } from "@pkcprotocol/pkc-logger";
import Debug from "debug";

// The Node build of pkc-js bundles its own debug settings. Give the pubsub
// client a private buffer controlled by the logger we enable here.
export const probeLogger = createLogger();

export function enableMonitorLogging() {
  // pkc-logger and the monitor load separate versions of debug. Only enabled
  // namespaces enter getLogs(), and a comment uses its own namespace to publish.
  const namespaces = "bitsocial-stats-monitor:*,pkc-js:comment,pkc-js:publication";
  Debug.enable(namespaces);
  Logger.enable(namespaces);
}

export async function publishWithProbeLogs(pkc, comment, address, debug) {
  let lastSequence = -1;
  const logFailure = async () => {
    // Signing can happen during publish. Never query an unfiltered client buffer.
    const signature = comment.signature?.signature;
    if (typeof signature !== "string" || !signature) return;
    try {
      const { entries } = await pkc.getLogs({ tags: { signature }, order: "desc", limit: 5 });
      // The same failure can emit both an error and a failed state.
      const recent = entries.filter(({ seq }) => seq > lastSequence);
      if (!recent.length) return;
      lastSequence = recent[0].seq;
      const lines = recent
        .reverse()
        .map(
          ({ namespace, level, msg }) =>
            `${namespace} ${level}: ${msg.slice(0, 500).replace(/\s+/g, " ")}`,
        );
      debug("fake challenge request to '%s' pkc-js logs: %s", address, lines.join(" | "));
    } catch (error) {
      debug("failed reading pkc-js logs for '%s': %s", address, error?.message ?? "unknown error");
    }
  };
  comment.on("error", logFailure);
  comment.on("publishingstatechange", (state) => {
    if (state === "failed") void logFailure();
  });
  try {
    await comment.publish();
  } catch (error) {
    await logFailure();
    throw error;
  }
}
