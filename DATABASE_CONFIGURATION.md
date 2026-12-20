# Database Configuration

## Production (Mainnet) Database

Your application is configured to use Supabase PostgreSQL database with transaction pooler mode, which is optimized for serverless applications.

### Connection Details

- **Host**: aws-1-ap-southeast-1.pooler.supabase.com
- **Port**: 6543
- **Database**: postgres
- **User**: postgres.zbxgunwlnovetidhvkat
- **Password**: XszyW3IPfwpqT881 (your secret Supabase DB password)
- **Pool Mode**: transaction

### Connection String

The DATABASE_URL environment variable should be set to:

```
DATABASE_URL=postgresql://postgres.zbxgunwlnovetidhvkat:XszyW3IPfwpqT881@aws-1-ap-southeast-1.pooler.supabase.com:6543/postgres
```

This connection string is optimized for serverless environments like Vercel, Cloudflare, or Pi App Platform.

## Environment Configuration

Make sure your [.env](file:///C:/Users/HP/B4U%20Esports/.env) file contains this DATABASE_URL:

```env
DATABASE_URL=postgresql://postgres.zbxgunwlnovetidhvkat:XszyW3IPfwpqT881@aws-1-ap-southeast-1.pooler.supabase.com:6543/postgres
```

## Testing Database Connection

To test your database connection, run:

```bash
npm run db:test
```

This will verify that your application can connect to the Supabase database using the provided credentials.

## Security Notes

- Never commit your actual database credentials to version control
- The [.env](file:///C:/Users/HP/B4U%20Esports/.env) file should be in your .gitignore to prevent accidental exposure of credentials
- Use the [.env.example](file:///C:/Users/HP/B4U%20Esports/.env.example) file to document the required environment variables without exposing sensitive data

# Database Configuration for Mainnet Deployment

To configure the application to use a real PostgreSQL database instead of the mock database, follow these steps:

## 1. Set up a PostgreSQL Database

You have several options:

### Option 1: Local PostgreSQL (if you have PostgreSQL installed)
- Install PostgreSQL on your local machine
- Create a database named `esports_pi_market`
- Note the username, password, host, port, and database name

### Option 2: Cloud PostgreSQL (Recommended for Production)
Popular options include:
- **Supabase** (Free tier available)
- **Render** (Free tier available)
- **Railway** (Free tier available)
- **AWS RDS**
- **Google Cloud SQL**
- **Azure Database for PostgreSQL**

## 2. Configure Environment Variables

### For Local Development:
1. Copy `.env.example` to `.env.local`:
   ```bash
   cp .env.example .env.local
   ```

2. Edit `.env.local` and uncomment the DATABASE_URL line, replacing the placeholder values:
   ```bash
   DATABASE_URL=postgresql://your_username:your_password@your_host:your_port/your_database
   ```

### For Vercel Deployment:
1. Go to your Vercel project dashboard
2. Navigate to Settings > Environment Variables
3. Add the following environment variable:
   - Name: `DATABASE_URL`
   - Value: `postgresql://your_username:your_password@your_host:your_port/your_database`
   - Environment: Production (and Development if needed)

## 3. Example Database URLs

### Local PostgreSQL:
```
DATABASE_URL=postgresql://postgres:mypassword@localhost:5432/esports_pi_market
```

### Supabase:
```
DATABASE_URL=postgresql://postgres:[YOUR_PASSWORD]@[YOUR_PROJECT_ID].supabase.co:5432/postgres
```

### Render:
```
DATABASE_URL=postgresql://username:password@host:port/database
```

## 4. Run Database Migrations

After setting up the database URL, run the database migrations to create the required tables:

```bash
npm run db:migrate
```

## 5. Verify Database Connection

To verify that the application is using the real database instead of the mock database, check the console logs when starting the application. You should see:

```
DATABASE_URL from env: SET
Database connection established
Database connection test successful: PostgreSQL XX.X.X
```

Instead of:
```
DATABASE_URL not set, using mock database
WARNING: Application is running with mock database. Data will not be persisted!
```

## 6. Test Profile Persistence

After configuring the real database:
1. Start the application
2. Log in with your Pi Network account
3. Edit your profile and save changes
4. Refresh the page or log out and back in
5. Verify that your profile information is preserved

## Troubleshooting

If you're still seeing mock data:
1. Double-check that DATABASE_URL is correctly set in your environment
2. Verify that the database URL format is correct
3. Ensure the database user has proper permissions
4. Check the application logs for any database connection errors
5. Make sure you're not running in a development environment that overrides the DATABASE_URL