import api from "@/lib/api";

function decodeKey(key: string) {
  const padded = key + "=".repeat((4 - (key.length % 4)) % 4);
  const bytes = window.atob(padded.replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(bytes, (char) => char.charCodeAt(0));
}

let currentSubscription: PushSubscription | null = null;

// Обновляем ключ и владельца существующей подписки без нового запроса разрешения.
export async function syncWebPush(registration: ServiceWorkerRegistration, create: boolean) {
  const session = localStorage.getItem("token");
  if (!session || Notification.permission !== "granted") return false;
  const existing = await registration.pushManager.getSubscription();
  if (session !== localStorage.getItem("token")) return false;
  currentSubscription = existing;
  if (!existing && !create) return false;

  const { publicKey } = await api<{ publicKey: string | null }>("/api/push/vapid-public-key", { auth: true });
  if (!publicKey || session !== localStorage.getItem("token")) return false;
  const expected = decodeKey(publicKey);
  const key = existing?.options.applicationServerKey;
  const sameKey = key && key.byteLength === expected.length && new Uint8Array(key).every((b, i) => b === expected[i]);
  if (existing && !sameKey) await unsubscribeWebPush();

  const subscription = existing && sameKey ? existing : await registration.pushManager.subscribe({
    userVisibleOnly: true,
    applicationServerKey: expected,
  });
  if (session !== localStorage.getItem("token")) {
    if (!localStorage.getItem("token")) await subscription.unsubscribe();
    return false;
  }
  currentSubscription = subscription;
  await api("/api/push/subscribe", {
    method: "POST", auth: true, body: { subscription: subscription.toJSON() },
  });
  return session === localStorage.getItem("token");
}

export async function unsubscribeWebPush() {
  const subscription = currentSubscription;
  if (!subscription) return;
  // Запрос запускаем до очистки JWT. Браузер отменяет подписку и при выходе без сети.
  const unregister = api("/api/push/unsubscribe", {
    method: "POST", auth: true, body: { endpoint: subscription.endpoint },
  });
  await Promise.all([unregister.catch(() => {}), subscription.unsubscribe()]);
  if (currentSubscription === subscription) currentSubscription = null;
}
