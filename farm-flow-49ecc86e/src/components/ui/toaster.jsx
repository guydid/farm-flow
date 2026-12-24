import { useToast } from "@/components/ui/use-toast";
import {
  Toast,
  ToastProvider,
  ToastViewport,
} from "@/components/ui/toast";

export function Toaster() {
  const { toasts } = useToast();

  return (
    <ToastProvider>
      {toasts.map(function ({ id, title, description, action, ...props }) {
        return (
          <Toast key={id} {...props}>
            <div className="min-w-0 break-words">
              <div className="text-sm font-medium">{title || description}</div>
              {/* בשגיאה מציגים גם את הפירוט — "שגיאה" לבדה לא אומרת מה לעשות */}
              {props.variant === "destructive" && title && description && (
                <div className="mt-1 text-sm opacity-90">{description}</div>
              )}
            </div>
            {action}
          </Toast>
        );
      })}
      <ToastViewport />
    </ToastProvider>
  );
}
