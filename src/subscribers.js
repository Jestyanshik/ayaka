import {
  ListSubscriberRows,
  ListSubscribers,
  RemoveSubscriber,
  UpsertSubscriberPreferences,
  UpdateSubscriberDeliveryStatuses,
  UpdateSubscriberUsernames,
} from './database.js';

export async function listSubscribers() {
  return ListSubscribers();
}

export async function upsertSubscriberPreferences(userId, username = '', options = {}) {
  return UpsertSubscriberPreferences(userId, username, options);
}

export async function removeSubscriber(userId) {
  return RemoveSubscriber(userId);
}

export async function listSubscriberRows() {
  return ListSubscriberRows();
}

export async function updateSubscriberUsernames(entries) {
  return UpdateSubscriberUsernames(entries);
}

export async function updateSubscriberDeliveryStatuses(entries) {
  return UpdateSubscriberDeliveryStatuses(entries);
}
