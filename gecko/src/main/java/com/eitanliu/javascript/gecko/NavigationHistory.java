package com.eitanliu.javascript.gecko;

import android.graphics.Bitmap;
import android.webkit.WebBackForwardList;
import android.webkit.WebHistoryItem;

final class NavigationHistory extends WebBackForwardList {
    private final String[] urls;
    private final String[] titles;
    private final int index;

    NavigationHistory(String[] urls, String[] titles, int index) {
        this.urls = urls.clone();
        this.titles = titles.clone();
        this.index = index;
    }

    @Override
    public WebHistoryItem getCurrentItem() {
        return getItemAtIndex(index);
    }

    @Override
    public int getCurrentIndex() {
        return index;
    }

    @Override
    public WebHistoryItem getItemAtIndex(int position) {
        if (position < 0 || position >= urls.length) return null;
        return new Item(urls[position], titles[position]);
    }

    @Override
    public int getSize() {
        return urls.length;
    }

    @Override
    protected NavigationHistory clone() {
        return new NavigationHistory(urls, titles, index);
    }

    private static final class Item extends WebHistoryItem {
        private final String url;
        private final String title;

        Item(String url, String title) {
            this.url = url;
            this.title = title;
        }

        @Override
        public String getUrl() {
            return url;
        }

        @Override
        public String getOriginalUrl() {
            return url;
        }

        @Override
        public String getTitle() {
            return title;
        }

        @Override
        public Bitmap getFavicon() {
            return null;
        }

        @Override
        protected Item clone() {
            return new Item(url, title);
        }
    }
}
