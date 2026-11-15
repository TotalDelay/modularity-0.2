// Door for "open the page in the user's browser". Same exported function on every system.
import * as linux from "./linux/open-page.ts";

export function openPage(url: string): Promise<void> {
  if (process.platform === "linux") return linux.openPage(url);
  return Promise.reject(new Error(`Opening the page is not written for ${process.platform} yet`));
}
