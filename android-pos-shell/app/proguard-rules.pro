# Keep GavilanHardware JS bridge methods
-keepclassmembers class com.tacosgavilan.pos.HardwareBridge {
    @android.webkit.JavascriptInterface <methods>;
}
