-- Drops BrandProfile.guidelineUrls, left behind by removing the brand
-- guideline document upload.
--
-- RUN THIS *AFTER* THE CODE DEPLOYS, not before -- the reverse of every other
-- migration in this directory. The column is being removed rather than added,
-- so the currently-deployed code still selects it and would break the moment
-- it disappears. Once the deploy that stops referencing it is live, nothing
-- reads the column and dropping it is inert.
--
-- There is also no hurry. An unused nullable column costs nothing; a dropped
-- one cannot be un-dropped. Leaving this un-run indefinitely is a perfectly
-- fine outcome.
--
-- Why the feature went: the upload had no UI and never had one. The help docs
-- said so outright -- "there is no document upload -- guidelines are plain
-- pasted text only" -- while the routes, the S3 presigning, the parser and
-- this column all existed and were reachable by API. Checked against
-- production on 2026-12-01 before deleting anything: all four BrandProfile
-- rows had guidelineUrls NULL, so no workspace had ever stored a document and
-- nothing is lost.
--
-- Safe to re-run.

ALTER TABLE "BrandProfile"
  DROP COLUMN IF EXISTS "guidelineUrls";
