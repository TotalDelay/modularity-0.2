// The data folder as a whole: what reading it found wrong, and reading it again after changes by hand.
import type { Router } from "../router.ts";
import type { StorageRouteDeps } from "./storage-routes.ts";
import type { IndexProblem } from "../../core/storage/types.ts";

// One log line per problem the index found.
export function logProblems(problems: readonly IndexProblem[], log: (line: string) => void): void {
  for (const problem of problems) log(`data folder problem: ${problem.path}: ${problem.message}`);
}

export function registerDataFolderRoutes(
  router: Router,
  { store, publish, log }: StorageRouteDeps & { log: (line: string) => void },
): void {
  router.add("GET", "/problems", () => ({ problems: store.problems() }));

  router.add("POST", "/reindex", async () => {
    const problems = await store.reindex();
    logProblems(problems, log);
    // Anything may have changed by hand: pages reload what they show.
    publish({ type: "data.reindexed", problems: problems.length });
    return { problems };
  });
}
