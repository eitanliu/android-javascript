package com.eitanliu.javascript.gecko;

import com.eitanliu.javascript.gecko.IGeckoEvents;
import com.eitanliu.javascript.gecko.IGeckoPage;

interface IGeckoRenderer {
    const int PROTOCOL = 1;
    IGeckoPage open(IGeckoEvents events, String profile, boolean privateBrowsing);
    String save(IGeckoPage page, String url);
}
