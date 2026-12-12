# Keep Wear OS entrypoints, Tiles, Complications, and Data Layer services
-keep class com.asaltyvet.alstead.wear.MainActivity { *; }
-keep class com.asaltyvet.alstead.wear.AlsteadTalkTileService { *; }
-keep class com.asaltyvet.alstead.wear.AlsteadComplicationService { *; }
-keep class com.asaltyvet.alstead.wear.WatchDataLayerListenerService { *; }

# Keep AgentMood enum names intact for dynamic res/raw/alstead_clip_<mood>.mp4 lookups
-keepclassmembers enum com.asaltyvet.alstead.wear.AgentMood {
  public static **[] values();
  public static ** valueOf(java.lang.String);
}

# Keep dynamic R.raw and R.drawable lookups intact under R8
-keep class com.asaltyvet.alstead.wear.R$raw { *; }
-keep class com.asaltyvet.alstead.wear.R$drawable { *; }

# Wear Tiles, Complications, and GMS Wearable Data Layer reflection safety
-keep class * extends androidx.wear.tiles.TileService { *; }
-keep class * extends androidx.wear.watchface.complications.datasource.SuspendingComplicationDataSourceService { *; }
-keep class * extends com.google.android.gms.wearable.WearableListenerService { *; }

# ProtoLayout & Tiles protobuf-lite reflective field/parser safety
-keep class * extends androidx.wear.protolayout.protobuf.GeneratedMessageLite { *; }
-keepclassmembers class androidx.wear.protolayout.proto.** { *; }
-keepclassmembers class androidx.wear.tiles.proto.** { *; }

# GMS Wearable Parcelable CREATOR safety
-keepclassmembers class com.google.android.gms.wearable.** implements android.os.Parcelable {
  public static final android.os.Parcelable$Creator CREATOR;
}
