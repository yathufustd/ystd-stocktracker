-- ==========================================================================
-- StokarS | Tambahkan akun Super Admin kedua (wildan.rizkyhrp@gmail.com)
-- Jalankan di Supabase SQL Editor (proyek yathufustd@gmail.com)
-- ==========================================================================

INSERT INTO private.superadmin_emails (email)
VALUES
  ('yathufustd@gmail.com'),
  ('wildan.rizkyhrp@gmail.com')
ON CONFLICT (email) DO NOTHING;

-- Pastikan hanya 2 email tersebut yang terdaftar sebagai Super Admin:
SELECT email, created_at FROM private.superadmin_emails ORDER BY email;
