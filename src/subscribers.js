import { ListSubscriberRows, ListSubscribers, ToggleSubscriber, UpdateSubscriberUsernames } from './database.js';

export async function listSubscribers() {
  return ListSubscribers();
}

export async function toggleSubscriber(userId, username = '') {
  return ToggleSubscriber(userId, username);
}

export async function listSubscriberRows() {
  return ListSubscriberRows();
}

export async function updateSubscriberUsernames(entries) {
  return UpdateSubscriberUsernames(entries);
}
