import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { katexWoff2 } from "./plugins/katexWoff2.ts";
import { pwaPrecache } from "./plugins/pwaPrecache.ts";
import { retryDynamicImport } from "./plugins/retryDynamicImport.ts";

const gateway = process.env.BOT_GATEWAY ?? "http://127.0.0.1:3780";
// Optional for local development: a gateway session cookie, so the dev server can talk to it without a browser login.
const devCookie = process.env.BOT_SESSION ? { cookie: `bot_session=${process.env.BOT_SESSION}` } : undefined;

const slashes = (id: string) => id.replaceAll("\\", "/");
const CHAT = slashes(fileURLToPath(new URL("./src/components/Chat.tsx", import.meta.url)));
let chatModules: Set<string> | undefined;
/**
 * What the chat imports statically and the shell doesn't already hold. Packages come along only as dependencies
 * of those modules: a barrel file such as lucide-react's lists every icon, used or not.
 */
function chatChunk(id: string, context: { getModuleInfo(id: string): { importedIds: string[] } | null }) {
  if (!chatModules) {
    chatModules = new Set([CHAT]);
    for (const module of chatModules) for (const next of context.getModuleInfo(module)?.importedIds ?? []) chatModules.add(slashes(next));
  }
  return chatModules.has(slashes(id)) && !id.includes("node_modules") ? "chat" : null;
}

export default defineConfig({
  plugins: [react(), tailwindcss(), katexWoff2(), retryDynamicImport(), pwaPrecache(),
    // A watching build works out the chat's modules again each time.
    { name: "chat-modules", buildStart() { chatModules = undefined; } }],
  build: {
    rolldownOptions: {
      output: {
        // A file that keeps its name is not downloaded again on an update (src/sw.ts). Without these
        // groups the entry holds everything, and lazy chunks import from it, so any change to the app
        // renames almost every file. What rarely changes gets its own chunk.
        codeSplitting: {
          groups: [
            { name: "runtime", test: /rolldown[\\/]runtime|vite[\\/]preload-helper/, priority: 30 },
            { name: "react", test: /[\\/]node_modules[\\/](?:react|react-dom|scheduler|zustand|clsx)[\\/]/, priority: 20 },
            { name: "vendor", tags: ["$initial"], test: /[\\/]node_modules[\\/]/, priority: 10 },
            { name: "markdown", test: /[\\/]node_modules[\\/](?:react-markdown|micromark|mdast|hast|unist|unified|vfile|property-information|@ungap)/, priority: 10 },
            { name: "en", test: /[\\/]shared[\\/]i18n[\\/]en\.mts$/, priority: 10 },
            // Groups switch off the automatic merging of shared startup code, which would leave 40 small files.
            { name: "app", tags: ["$initial"] },
            // The chat loads right after the shell (LazyChat): two files, not one per module other views share.
            { name: chatChunk, debugName: "chat" },
          ],
        },
      },
    },
  },
  server: {
    port: 5180,
    proxy: {
      "/api": { target: gateway, changeOrigin: true, headers: devCookie },
      "/t3": { target: gateway, changeOrigin: true, ws: true, headers: devCookie },
    },
  },
});
