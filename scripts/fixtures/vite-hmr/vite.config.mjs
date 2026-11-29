function echoPlugin() {
  return {
    name: "hostname-smoke-echo",
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        if (!String(request.url ?? "").startsWith("/__echo")) {
          next();
          return;
        }
        response.setHeader("content-type", "application/json");
        response.end(JSON.stringify({ url: request.url ?? "" }));
      });
    },
  };
}

export default {
  plugins: [echoPlugin()],
  resolve: {
    alias: {
      "@vite/env": "/src/env-shim.js",
    },
  },
};
