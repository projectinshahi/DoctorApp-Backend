-- Tests folder tree: license type -> (specialty) -> exam -> papers, mirroring
-- the client's reference folders. Additive only: existing papers keep
-- folderId NULL ("Unfiled") and behave exactly as before.
-- Top-level names (parentId NULL) are kept unique by the API and the seed
-- script; Postgres treats NULLs as distinct in the unique index below.
ALTER TABLE "tests" ADD COLUMN "folderId" INTEGER;

CREATE TABLE "test_folders" (
    "id" SERIAL NOT NULL,
    "name" TEXT NOT NULL,
    "parentId" INTEGER,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "test_folders_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "test_folders_parentId_sortOrder_idx" ON "test_folders"("parentId", "sortOrder");

CREATE UNIQUE INDEX "test_folders_parentId_name_key" ON "test_folders"("parentId", "name");

CREATE INDEX "tests_folderId_idx" ON "tests"("folderId");

ALTER TABLE "tests" ADD CONSTRAINT "tests_folderId_fkey"
    FOREIGN KEY ("folderId") REFERENCES "test_folders"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "test_folders" ADD CONSTRAINT "test_folders_parentId_fkey"
    FOREIGN KEY ("parentId") REFERENCES "test_folders"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
