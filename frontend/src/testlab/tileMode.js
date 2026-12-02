// Development-only flags for participant views shown inside Test Lab tiles.
// TestLabTile sets them when it hands a session to a tile; in production builds
// import.meta.env.DEV is false, so these always return false.
const read = (key) => {
  try {
    return sessionStorage.getItem(key);
  } catch {
    return null;
  }
};
export const isTestLabTile = () => import.meta.env.DEV && read("cime_test_lab_tile") === "1";
export const tileFollows = () => isTestLabTile() && read("cime_test_lab_follow") !== "0";
export function setTileFollow(follow) {
  try {
    sessionStorage.setItem("cime_test_lab_follow", follow ? "1" : "0");
  } catch {
    /* ignore */
  }
}
