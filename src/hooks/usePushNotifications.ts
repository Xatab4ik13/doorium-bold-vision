import { useState, useEffect, useCallback } from "react";
import { syncWebPush, unsubscribeWebPush } from "@/lib/webPush";

export function usePushNotifications() {
  const isSupported = typeof Notification !== "undefined" && "serviceWorker" in navigator && "PushManager" in window;
  const [isSubscribed, setIsSubscribed] = useState(false);
  const [loading, setLoading] = useState(isSupported);

  useEffect(() => {
    if (!isSupported) return;
    let disposed = false;
    navigator.serviceWorker.register("/sw.js")
      .then(() => navigator.serviceWorker.ready)
      .then((registration) => !disposed && syncWebPush(registration, false))
      .then((active) => { if (!disposed) setIsSubscribed(active); })
      .catch(() => { if (!disposed) setIsSubscribed(false); })
      .finally(() => { if (!disposed) setLoading(false); });
    return () => { disposed = true; };
  }, [isSupported]);

  const subscribe = useCallback(async () => {
    if (!isSupported) return false;
    setLoading(true);
    try {
      if (await Notification.requestPermission() !== "granted") return false;
      const active = await syncWebPush(await navigator.serviceWorker.ready, true);
      setIsSubscribed(active);
      return active;
    } catch {
      return false;
    } finally {
      setLoading(false);
    }
  }, [isSupported]);

  const unsubscribe = useCallback(async () => {
    setLoading(true);
    try {
      await unsubscribeWebPush();
      setIsSubscribed(false);
      return true;
    } catch {
      return false;
    } finally {
      setLoading(false);
    }
  }, []);

  return { isSubscribed, isSupported, loading, subscribe, unsubscribe };
}
