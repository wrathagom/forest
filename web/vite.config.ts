import { defineConfig } from "vite";
import solid from "vite-plugin-solid";

export default defineConfig({
  plugins: [solid()],
  server: {
    proxy: {
      "/api": "http://127.0.0.1:52810",
    },
  },
  test: {
    environment: "jsdom",
    globals: true,
  },
});
