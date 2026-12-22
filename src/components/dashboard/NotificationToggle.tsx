import { BellOff, BellRing } from "lucide-react";
import { usePushNotifications } from "@/hooks/usePushNotifications";
import { toast } from "sonner";

const NotificationToggle = () => {
  const { isSubscribed, isSupported, loading, subscribe, unsubscribe } = usePushNotifications();

  if (!isSupported) return null;

  const handleToggle = async () => {
    if (isSubscribed) {
      if (await unsubscribe()) toast.success("Уведомления отключены");
      else toast.error("Не удалось отключить уведомления");
    } else {
      const ok = await subscribe();
      if (ok) {
        toast.success("Уведомления включены!");
      } else if (Notification.permission === "denied") {
        toast.error("Уведомления заблокированы в настройках браузера");
      } else {
        toast.error("Не удалось включить уведомления");
      }
    }
  };

  return (
    <button
      onClick={handleToggle}
      disabled={loading}
      className="flex items-center gap-1.5 py-2 px-3 rounded-xl text-muted-foreground active:opacity-60 transition-opacity disabled:opacity-40"
      aria-label={isSubscribed ? "Отключить уведомления" : "Включить уведомления"}
    >
      {isSubscribed ? (
        <BellRing size={18} className="text-primary" />
      ) : (
        <BellOff size={18} />
      )}
    </button>
  );
};

export default NotificationToggle;
