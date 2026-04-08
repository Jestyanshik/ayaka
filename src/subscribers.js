import { ListSubscribers, ToggleSubscriber } from './database.js';

export async function listSubscribers() {
  return ListSubscribers();
}

export async function toggleSubscriber(userId) {
  return ToggleSubscriber(userId);
}
