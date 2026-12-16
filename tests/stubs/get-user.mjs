import { USER_ID } from "../search-limit-state.mjs";

export async function getUser() {
  return { id: USER_ID, email: "reader@example.com" };
}
