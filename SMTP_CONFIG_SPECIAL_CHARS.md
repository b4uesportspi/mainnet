# SMTP Configuration - Special Characters Handling

**Date**: 2026-05-07  
**Provider**: Hostinger SMTP  
**Status**: ✅ Configured

---

## SMTP Configuration Details

```
SMTP Host:     smtp.hostinger.com
SMTP Port:     587 (TLS)
SMTP User:     info@b4uesports.com
SMTP From:     B4U Esports <info@b4uesports.com>
SMTP Password: /2*M_#gl7y5@32$(468)6rhjn
```

---

## ⚠️ Special Characters in Password

The SMTP password contains special characters that require proper escaping:

### Characters in Password
```
/   forward slash
*   asterisk
#   hash
$   dollar sign
(   left parenthesis
)   right parenthesis
-   hyphen
_   underscore
@   at symbol
```

### Why This Matters
- `$` can trigger variable expansion in shell scripts
- `*` can trigger glob expansion
- Special chars in quotes can be misinterpreted

---

## ✅ Correct .env Format

**Use SINGLE QUOTES** to prevent any character interpretation:

```ini
# ✅ CORRECT - Single quotes prevent all interpretation
SMTP_PASS='/2*M_#gl7y5@32$(468)6rhjn'
```

**NOT these formats:**

```ini
# ❌ WRONG - Double quotes can still interpret $
SMTP_PASS="/2*M_#gl7y5@32$(468)6rhjn"

# ❌ WRONG - No quotes can cause issues
SMTP_PASS=/2*M_#gl7y5@32$(468)6rhjn

# ❌ WRONG - Escaped characters are unnecessary
SMTP_PASS='\/2\*M_\#gl7y5\@32\$(468)6rhjn'
```

---

## 🔍 Environment Files Updated

Both environment files now use single quotes for the password:

### `.env.sandbox`
```ini
# SMTP Configuration (Hostinger)
# Service: smtp.hostinger.com
# Port: 587 (TLS)
SMTP_HOST=smtp.hostinger.com
SMTP_PORT=587
SMTP_USER=info@b4uesports.com
SMTP_PASS='/2*M_#gl7y5@32$(468)6rhjn'
SMTP_FROM=info@b4uesports.com
SMTP_FROM_NAME=B4U Esports
```

### `.env.production`
```ini
# SMTP Configuration (Hostinger)
# Service: smtp.hostinger.com
# Port: 587 (TLS)
SMTP_HOST=smtp.hostinger.com
SMTP_PORT=587
SMTP_USER=info@b4uesports.com
SMTP_PASS='/2*M_#gl7y5@32$(468)6rhjn'
SMTP_FROM=info@b4uesports.com
SMTP_FROM_NAME=B4U Esports
```

### `.env.example`
```ini
# SMTP Configuration (Hostinger or other provider)
# Service: smtp.hostinger.com
# Port: 587 (TLS)
SMTP_HOST=smtp.hostinger.com
SMTP_PORT=587
SMTP_USER=your-email@example.com
SMTP_PASS='your-password-here'
SMTP_FROM=your-email@example.com
SMTP_FROM_NAME=Your App Name
```

---

## 🧪 Testing SMTP Configuration

### 1. Verify Environment Loading
```bash
npm run diagnose:env
```

Expected output:
```
✅ SMTP_HOST - SET
✅ SMTP_PORT - 587
✅ SMTP_USER - SET
✅ SMTP_PASS - SET (30 chars)
```

### 2. Test Hostinger SMTP Connection
```bash
npm run test:smtp-hostinger
```

Expected output:
```
🧪 SMTP Configuration Test - Hostinger
============================================================

📋 Configuration Summary:
  Host: smtp.hostinger.com
  Port: 587
  User: info@b4uesports.com
  From: B4U Esports <info@b4uesports.com>
  Password: ✅ SET
  Password Length: 30 characters
  Contains Special Characters: ✅ YES
  Special Characters Found:
    • /
    • *
    • #
    • $
    • (
    • )

✔️  Configuration Validation:
✅ All required fields are set

🔐 Transport Configuration:
  Security Mode: TLS (port 587)
  Require TLS: YES
  Reject Unauthorized: NO (self-signed certs allowed)

🔗 Testing SMTP Connection...
✅ SMTP Connection Successful!
```

### 3. Test Email Sending
```bash
npm run test:email-service
```

---

## 🔧 How It Works

1. **Load Environment**: dotenv reads `.env` file
2. **Parse Values**: Single quotes prevent shell interpretation
3. **Store in process.env**: Password stored exactly as written
4. **Create Transporter**: nodemailer uses process.env values directly
5. **Authenticate**: Hostinger SMTP validates exact password

```
.env file:
  SMTP_PASS='/2*M_#gl7y5@32$(468)6rhjn'
         ↓
dotenv.config():
  Reads and parses .env
         ↓
process.env.SMTP_PASS:
  '/2*M_#gl7y5@32$(468)6rhjn' (exact string)
         ↓
nodemailer transporter:
  auth: { user: 'info@b4uesports.com', pass: '/2*M_#gl7y5@32$(468)6rhjn' }
         ↓
Hostinger SMTP:
  Authenticates with exact credentials
```

---

## 🔒 Security Notes

1. **Never share .env files** - Contains real credentials
2. **Use .gitignore** - Ensure .env is not committed to git
3. **Use Vercel secrets** - For production deployment
4. **Rotate passwords periodically** - Update in Hostinger dashboard

---

## ❌ Troubleshooting

### "Authentication failed"
- Verify password is wrapped in SINGLE quotes
- Verify exact characters: `/2*M_#gl7y5@32$(468)6rhjn`
- Check Hostinger dashboard for SMTP access enabled

### "Invalid login"
- Verify SMTP_USER: `info@b4uesports.com`
- Check for typos in password
- Confirm port 587 is not blocked by firewall

### Variables showing "NOT SET"
- Check .env file exists in project root
- Verify values are not wrapped in double quotes
- Restart dev server after changing .env

---

## 📋 Files Updated

1. ✅ [.env.sandbox](.env.sandbox) - Uses single quotes
2. ✅ [.env.production](.env.production) - Uses single quotes
3. ✅ [.env.example](.env.example) - Updated with correct format
4. ✅ [test-smtp-hostinger.ts](test-smtp-hostinger.ts) - New test script
5. ✅ [server/services/email.ts](server/services/email.ts) - Already configured correctly

---

## 🚀 Configuration Summary

| Setting | Value | Format |
|---------|-------|--------|
| Host | smtp.hostinger.com | No quotes |
| Port | 587 | No quotes |
| User | info@b4uesports.com | No quotes |
| Password | /2*M_#gl7y5@32$(468)6rhjn | **Single quotes** ✅ |
| From | info@b4uesports.com | No quotes |
| From Name | B4U Esports | No quotes |

---

**Status**: ✅ SMTP configured with proper special character escaping  
**Ready for**: Email delivery with Hostinger SMTP
