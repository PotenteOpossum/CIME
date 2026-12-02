import { useEffect } from "react";
import { apiRequest } from "../api/client.js";
import { useAuth } from "../contexts/AuthContext.jsx";
import { setTileFollow, tileFollows } from "./tileMode.js";

// Runs only inside Test Lab tiles (development). While the tile follows its
// participant, it opens the room the participant is currently in: the private
// interview first, then the group room, then the collective review. The Test
// Lab switches following on or off with a postMessage.
const pickRoom = (rooms) =>
  [...rooms].sort((a, b) => b.id - a.id).find((r) => r.room_type !== "personal" && r.is_active) ||
  rooms.find((r) => r.room_type === "personal" && r.is_active && !r.collection_complete) ||
  null;

export default function TestLabAutopilot() {
  const { token } = useAuth();
  useEffect(() => {
    const onMessage = (event) => {
      let host = "";
      try {
        host = new URL(event.origin).hostname;
      } catch {
        return;
      }
      if (!["localhost", "127.0.0.1"].includes(host)) return;
      if (typeof event.data?.cimeTestLab?.follow === "boolean") setTileFollow(event.data.cimeTestLab.follow);
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, []);
  useEffect(() => {
    if (!token) return undefined;
    let busy = false;
    const timer = setInterval(async () => {
      if (busy || !tileFollows()) return;
      busy = true;
      try {
        const { rooms = [] } = await apiRequest("/rooms", {}, token);
        const target = pickRoom(rooms);
        if (!target) return;
        const current = Number(window.location.hash.match(/^#\/chat\/(\d+)/)?.[1]);
        if (current === target.id) return;
        const here = rooms.find((r) => r.id === current);
        const stale =
          !here ||
          !here.is_active ||
          (here.room_type === "personal" && (here.collection_complete || target.room_type !== "personal"));
        if (stale) window.location.hash = `#/chat/${target.id}`;
      } catch {
        /* not started yet or between phases: try again */
      } finally {
        busy = false;
      }
    }, 2500);
    return () => clearInterval(timer);
  }, [token]);
  return null;
}
