export function activityFeed(snapshot) {
  return Array.isArray(snapshot?.activity) ? snapshot.activity : [];
}
