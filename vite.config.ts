import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { cloudflare } from "@cloudflare/vite-plugin";

// Local dev runs without a Cloudflare login: remote-only bindings (Workers AI) are off,
// so AI buttons answer "AI is not set up". Set CF_REMOTE_BINDINGS=1 to use real Workers AI.
export default defineConfig({
  plugins: [react(), cloudflare({ remoteBindings: process.env.CF_REMOTE_BINDINGS === "1" })],
});
