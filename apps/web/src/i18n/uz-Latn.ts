import type { Messages } from './ru';

// Oʻzbekcha (lotin) matnlar. Qoralama: atamalarni kompaniya tomonidan
// tayinlangan tekshiruvchi tasdiqlashi kerak (TZ 1.1, 11-boʻlim).
export const uzLatn: Messages = {
  app: {
    title: 'Texnik asos',
    lead: 'Dastur ishlab chiqishga tayyorlandi. Bu ekranda server va maʼlumotlar bazasi ishlayotgani koʻrinadi.',
  },
  lang: { label: 'Til', ru: 'RU', uz: 'UZ' },
  status: {
    title: 'Tizim holati',
    server: 'Dastur serveri',
    database: 'Maʼlumotlar bazasi',
    migrations: 'Qoʻllangan migratsiyalar',
    version: 'Dastur versiyasi',
    checked: 'Tekshirildi',
    ok: 'Ishlayapti',
    fail: 'Aloqa yoʻq',
    loading: 'Tekshirilmoqda…',
    retry: 'Qayta tekshirish',
    hint: 'Agar baza javob bermasa, uni «mp run db:start» buyrugʻi bilan ishga tushiring.',
  },
  next: {
    title: 'Keyingi qadam',
    body: '2-qadam — dasturga kirish, xodimlar rollari, kirish huquqlari va profilda tilni tanlash.',
  },
};
