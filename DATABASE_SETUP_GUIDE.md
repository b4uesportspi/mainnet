# Database Setup Guide

This guide will help you set up a PostgreSQL database for the B4U Esports application. For production deployment, you're using Supabase PostgreSQL with transaction pooler mode.

For detailed information about your production database configuration, please refer to [DATABASE_CONFIGURATION.md](./DATABASE_CONFIGURATION.md).

## Production Database (Supabase)

Your application is already configured to use the Supabase PostgreSQL database with the following connection details:

- **Host**: aws-1-ap-southeast-1.pooler.supabase.com
- **Port**: 6543
- **Database**: postgres
- **User**: postgres.zbxgunwlnovetidhvkat
- **Password**: XszyW3IPfwpqT881 (your secret Supabase DB password)

For detailed configuration information, please refer to [DATABASE_CONFIGURATION.md](./DATABASE_CONFIGURATION.md).

### Using Render (Alternative Cloud Option)

1. **Create a Render Account**
   - Go to [https://render.com/](https://render.com/)
   - Sign up for a free account

2. **Create a PostgreSQL Database**
   - Click "New" and select "PostgreSQL"
   - Give your database a name (e.g., "b4u-esports-db")
   - Select "Free" plan
   - Click "Create Database"

3. **Get Your Database Connection String**
   - Once created, go to your database dashboard
   - Copy the "External Database URL"

4. **Update Your Environment File**
   - Open your [.env.local](file:///c%3A/Users/HP/B4U%20Esports/.env.local) file
   - Uncomment the DATABASE_URL line and paste your connection string

## Option 2: Local PostgreSQL Installation

### Windows

1. **Download and Install PostgreSQL**
   - Go to [https://www.postgresql.org/download/windows/](https://www.postgresql.org/download/windows/)
   - Download the installer
   - Run the installer and follow the setup wizard
   - Remember the password you set for the postgres user

2. **Create the Database**
   - Open pgAdmin (installed with PostgreSQL)
   - Right-click "Databases" and select "Create" > "Database"
   - Name it "esports_pi_market"
   - Click "Save"

3. **Update Your Environment File**
   - Open your [.env.local](file:///c%3A/Users/HP/B4U%20Esports/.env.local) file
   - Uncomment the DATABASE_URL line and set it to:
     ```env
     DATABASE_URL=postgresql://postgres:your_password@localhost:5432/esports_pi_market
     ```

### macOS

1. **Install PostgreSQL**
   - Using Homebrew:
     ```bash
     brew install postgresql
     brew services start postgresql
     ```

2. **Create the Database**
   ```bash
   createdb esports_pi_market
   ```

3. **Update Your Environment File**
   - Open your [.env.local](file:///c%3A/Users/HP/B4U%20Esports/.env.local) file
   - Uncomment the DATABASE_URL line and set it to:
     ```env
     DATABASE_URL=postgresql://postgres:your_password@localhost:5432/esports_pi_market
     ```

### Linux (Ubuntu/Debian)

1. **Install PostgreSQL**
   ```bash
   sudo apt update
   sudo apt install postgresql postgresql-contrib
   sudo systemctl start postgresql.service
   ```

2. **Create the Database**
   ```bash
   sudo -u postgres createdb esports_pi_market
   ```

3. **Update Your Environment File**
   - Open your [.env.local](file:///c%3A/Users/HP/B4U%20Esports/.env.local) file
   - Uncomment the DATABASE_URL line and set it to:
     ```env
     DATABASE_URL=postgresql://postgres:your_password@localhost:5432/esports_pi_market
     ```

## Initialize the Database

After setting up your database, run these commands to initialize the database schema:

```bash
# Test database connection (optional but recommended)
npm run db:test

# Initialize database tables
npm run db:init

# Run database migrations (including wallet address update)
npm run db:migrate

# Seed initial data (packages)
npm run seed
```

## Recent Database Changes

### Migration 0002: Wallet Address Nullable
- Made the [wallet_address](file://c:\Users\HP\B4U%20Esports\shared\schema.ts#L12-L12) column in the users table nullable to accommodate users who haven't connected their wallet yet
- This change allows for a better user experience where wallet addresses are connected after the first purchase

To apply this migration:
```bash
npm run db:migrate
```

## Troubleshooting

### Connection Issues

If you're having trouble connecting to your database:

1. **Check Your Connection String**
   - Make sure there are no extra spaces
   - Verify the username, password, host, port, and database name

2. **Firewall Settings**
   - For cloud databases, ensure your IP is allowed to connect
   - Some services require you to add your IP to an allowlist

3. **SSL Configuration**
   - Some cloud providers require SSL connections
   - The application should handle this automatically, but you may need to adjust settings

### Testing Your Connection

You can test your database connection with:
```bash
npm run db:test
```

This will tell you if your database is properly configured and accessible.