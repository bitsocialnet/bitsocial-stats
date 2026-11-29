import fs from "node:fs/promises";
import { SEEDIT_COMMUNITIES_VERSION } from "../../monitor/lib/seedit-communities.js";

// The document behind GET /api/v1/seedit/communities: each Seedit default community's record time
// and most popular post, which the monitor writes to a file (monitor/lib/seedit-communities.js).
// The snapshot store reads that file on its own schedule, so requests never touch the file or
// cause any upstream work.

export const SEEDIT_COMMUNITIES_KEY = "seedit:communities";
// How often the snapshot is rebuilt, and how long clients may cache it. The monitor rewrites the
// file every minute too.
export const SEEDIT_COMMUNITIES_SECONDS = 60;

export const createSeeditCommunitiesSource = ({ filePath, readFile = fs.readFile }) => {
  let lastError;

  return {
    async documents() {
      try {
        const { version, generatedAt, communities } = JSON.parse(await readFile(filePath, "utf8"));
        if (
          version !== SEEDIT_COMMUNITIES_VERSION ||
          !Number.isFinite(generatedAt) ||
          !Array.isArray(communities)
        ) {
          throw new Error(`expected a version ${SEEDIT_COMMUNITIES_VERSION} communities snapshot`);
        }
        lastError = undefined;
        return {
          documents: new Map([[SEEDIT_COMMUNITIES_KEY, { version, generatedAt, communities }]]),
          errors: [],
        };
      } catch (error) {
        // Until the monitor writes its first file, every retry fails the same way; say it once.
        const message = `Seedit communities: cannot read ${filePath}: ${error.message}`;
        const errors = message === lastError ? [] : [message];
        lastError = message;
        return { documents: new Map(), errors };
      }
    },
  };
};
