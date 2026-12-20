import jwt from 'jsonwebtoken';

const BASE = 'https://b4uesportspi.vercel.app';
const OWNER_PI_UID = process.env.OWNER_PI_UID;
const OWNER_USER_ID = process.env.OWNER_USER_ID;
const OWNER_PI_USERNAME = process.env.OWNER_PI_USERNAME;
const SESSION_SECRET = process.env.JWT_SECRET;

if (!OWNER_PI_UID || !OWNER_USER_ID || !OWNER_PI_USERNAME || !SESSION_SECRET) {
  throw new Error('Set OWNER_PI_UID, OWNER_USER_ID, OWNER_PI_USERNAME, and JWT_SECRET before running this script.');
}

const token = jwt.sign(
  { userId: OWNER_USER_ID, piUID: OWNER_PI_UID, username: OWNER_PI_USERNAME },
  SESSION_SECRET,
  { algorithm: 'HS256', expiresIn: '1h' }
);

console.log('Sending 1 Pi refund to rinzindo4ji...');
const res = await fetch(`${BASE}/api/payments/a2u/refund`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
  body: JSON.stringify({ piUID: OWNER_PI_UID, amount: 1, reason: `B4U Esports — 1 Pi refund to ${OWNER_PI_USERNAME}` })
});
const data = await res.json();
console.log('Status:', res.status);
console.log('Result:', JSON.stringify(data, null, 2));
