const { state } = require("./harness-state.cjs");

async function requireAuth() {
  if (!state.user) {
    throw new Error("Unauthorized");
  }
  return state.user;
}

module.exports = { requireAuth };
