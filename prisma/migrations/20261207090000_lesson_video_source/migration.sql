-- Who made a lesson's videos: the student app's video section shows
-- "AI Videos" and "Teacher's lessons" as separate sections. Additive only:
-- every existing lesson becomes 'ai', which is what the section was called.
CREATE TYPE "VideoSource" AS ENUM ('ai', 'teacher');

ALTER TABLE "lessons" ADD COLUMN "videoSource" "VideoSource" NOT NULL DEFAULT 'ai';
