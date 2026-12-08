package com.mooc.autonext;

import android.content.Context;
import android.util.AttributeSet;
import android.view.View;
import android.webkit.WebView;

public class KeepAliveWebView extends WebView {
    private boolean keepAlive = true;

    public KeepAliveWebView(Context context) {
        super(context);
    }

    public KeepAliveWebView(Context context, AttributeSet attrs) {
        super(context, attrs);
    }

    public KeepAliveWebView(Context context, AttributeSet attrs, int defStyleAttr) {
        super(context, attrs, defStyleAttr);
    }

    public void setKeepAlive(boolean enabled) {
        this.keepAlive = enabled;
    }

    @Override
    protected void onWindowVisibilityChanged(int visibility) {
        if (keepAlive && visibility != View.VISIBLE) {
            super.onWindowVisibilityChanged(View.VISIBLE);
            return;
        }
        super.onWindowVisibilityChanged(visibility);
    }
}
