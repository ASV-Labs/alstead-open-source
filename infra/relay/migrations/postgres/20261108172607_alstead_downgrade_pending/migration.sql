CREATE TABLE "relay_alstead_downgrade_pending" (
	"user_id" varchar(191) PRIMARY KEY,
	"first_zero_seen_at" varchar(64) NOT NULL
);
