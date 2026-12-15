import { BASE_URL } from '@/api/localClient';

// קבצים מזדהים בעוגיית HttpOnly שהשרת מציב — הסשן לא מופיע בכתובת.
// העוגייה נשלחת רק ל-origin של ה-API, ולכן כתובת /uploads שנשמרה עם דומיין או
// פרוטוקול ישן מוחזרת אליו.
const API_ORIGIN = String(BASE_URL || '').replace(/\/api\/?$/, '');

export function fileHref(url) {
  if (!url) return null;
  const m = String(url).match(/^(?:https?:\/\/[^/]+)?(\/uploads\/[^/]+)$/);
  return m ? `${API_ORIGIN}${m[1]}` : url;
}
