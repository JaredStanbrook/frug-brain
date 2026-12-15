-- Login lockout per client address, so a stranger's wrong guesses can't lock the owner out.
ALTER TABLE login_failures ADD COLUMN ip TEXT NOT NULL DEFAULT '';
CREATE INDEX login_failures_ip ON login_failures (ip, created_at);
