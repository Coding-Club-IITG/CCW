module.exports = {
  apps: [
    {
      name: "ccw-web",
      cwd: __dirname,
      // PM2 needs the listening Node process to share the port between workers
      script: "node_modules/next/dist/bin/next",
      interpreter: "node",
      args: "start --hostname 127.0.0.1",
      instances: 4,
      exec_mode: "cluster",
      listen_timeout: 30000,
      kill_timeout: 15000,
      env: {
        NODE_ENV: "production",
        PORT: 3077,
      },
    },
    {
      name: "ccw-worker",
      cwd: __dirname,
      script: "src/worker.ts",
      interpreter: "node",
      node_args: "--import tsx",
      instances: 1,
      exec_mode: "fork",
      wait_ready: true,
      listen_timeout: 30000,
      kill_timeout: 30000,
      env: {
        NODE_ENV: "production",
      },
    },
  ],
};
