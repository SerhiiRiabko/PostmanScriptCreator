module.exports = {
  apps: [{
    name: 'postman-script-creator',
    script: 'index.js',
    cwd: '/home/deploy/apps/PostmanScriptCreator',
    env: {
      NODE_ENV: 'production',
      PORT: 3001,
    },
    restart_delay: 3000,
    max_restarts: 10,
  }],
};
