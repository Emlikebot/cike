package com.emlikebot.cike;

import android.os.Bundle;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(RecorderPlugin.class);   // 后台录音
        super.onCreate(savedInstanceState);
    }
}
