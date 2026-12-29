import "dotenv/config";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "../src/generated/prisma";
import bcrypt from "bcrypt";

const adapter = new PrismaPg({ connectionString: process.env.DATABASE_URL });
const prisma = new PrismaClient({ adapter });

const MIN_PASSWORD_LENGTH = 8; // same rule as scripts/createFirstAdmin.js

// Credentials come only from the environment (shell or .env), never from this file.
function readCredentials() {
  const email = (process.env.ADMIN_EMAIL ?? "").trim();
  const plainPassword = process.env.ADMIN_PASSWORD ?? "";

  const missing = [
    !email && "ADMIN_EMAIL",
    !plainPassword.trim() && "ADMIN_PASSWORD",
  ].filter(Boolean);
  if (missing.length > 0) {
    console.error(`Missing environment variable(s): ${missing.join(", ")}. Nothing was changed.`);
    process.exit(1);
  }
  if (plainPassword.length < MIN_PASSWORD_LENGTH) {
    console.error(`ADMIN_PASSWORD must be at least ${MIN_PASSWORD_LENGTH} characters. Nothing was changed.`);
    process.exit(1);
  }

  return { email, plainPassword };
}

async function main() {
  // Checked before any database query.
  const { email, plainPassword } = readCredentials();

  const existingAdmin = await prisma.admin.findFirst();

  if (existingAdmin) {
    console.log("Admin already exists. Skipping creation.");
    console.log(`Existing admin email: ${existingAdmin.email}`);
    return;
  }

  const hashedPassword = await bcrypt.hash(plainPassword, 10);

  const admin = await prisma.admin.create({
    data: {
      email,
      password: hashedPassword,
      name: "Super Admin",
    },
  });

  console.log("Admin created successfully:", admin.email);
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });