import jwt from 'jsonwebtoken';

const BASE = 'https://b4uesportspi.vercel.app';
const OWNER_PI_UID = process.env.OWNER_PI_UID;
const OWNER_USER_ID = process.env.OWNER_USER_ID;
const OWNER_PI_USERNAME = process.env.OWNER_PI_USERNAME;
const SECRET = process.env.JWT_SECRET;

if (!OWNER_PI_UID || !OWNER_USER_ID || !OWNER_PI_USERNAME || !SECRET) {
  throw new Error('Set OWNER_PI_UID, OWNER_USER_ID, OWNER_PI_USERNAME, and JWT_SECRET before running this script.');
}

const token = jwt.sign(
  { userId: OWNER_USER_ID, piUID: OWNER_PI_UID, username: OWNER_PI_USERNAME },
  SECRET, { algorithm: 'HS256', expiresIn: '1h' }
);

const r = await fetch(`${BASE}/api/payments/a2u/status`, {
  headers: { Authorization: `Bearer ${token}` }
});
const d = await r.json();
console.log('Status:', r.status);
console.log(JSON.stringify(d, null, 2));
