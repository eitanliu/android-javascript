package com.eitanliu.javascript.gecko;

import android.os.BadParcelableException;
import android.os.Parcel;
import android.os.Parcelable;
import android.os.SharedMemory;
import android.system.ErrnoException;
import android.system.OsConstants;

import androidx.annotation.RequiresApi;

import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;

/** 大页面和脚本走只读共享内存。接收方复制数据后立即关闭描述符。 */
@RequiresApi(30)
public final class TextPayload implements Parcelable {
    private static final int INLINE_LIMIT = 32 * 1024;
    public static final int MAX_BYTES = 8 * 1024 * 1024;
    public final String text;

    public TextPayload(String text) {
        if (!fits(text)) {
            throw new IllegalArgumentException("Invalid payload length");
        }
        this.text = text;
    }

    public static boolean fits(String value) {
        return value != null && value.length() <= MAX_BYTES && (value.length() <= MAX_BYTES / 3
                || value.getBytes(StandardCharsets.UTF_8).length <= MAX_BYTES);
    }

    @Override
    public int describeContents() {
        return text.length() > INLINE_LIMIT ? CONTENTS_FILE_DESCRIPTOR : 0;
    }

    @Override
    public void writeToParcel(Parcel out, int flags) {
        if (text.length() <= INLINE_LIMIT) {
            out.writeBoolean(false);
            out.writeString(text);
            return;
        }
        byte[] bytes = text.getBytes(StandardCharsets.UTF_8);
        out.writeBoolean(true);
        try (SharedMemory memory = SharedMemory.create("WebView", bytes.length)) {
            ByteBuffer buffer = memory.mapReadWrite();
            try {
                buffer.put(bytes);
            } finally {
                SharedMemory.unmap(buffer);
            }
            if (!memory.setProtect(OsConstants.PROT_READ)) {
                throw new IllegalStateException("Cannot protect shared page");
            }
            memory.writeToParcel(out, flags);
        } catch (ErrnoException error) {
            throw new BadParcelableException(error);
        }
    }

    public static final Creator<TextPayload> CREATOR = new Creator<>() {
        @Override
        public TextPayload createFromParcel(Parcel in) {
            if (!in.readBoolean()) return new TextPayload(in.readString());
            try (SharedMemory memory = SharedMemory.CREATOR.createFromParcel(in)) {
                if (memory.getSize() > MAX_BYTES) throw new BadParcelableException("Page too large");
                ByteBuffer buffer = memory.mapReadOnly();
                try {
                    return new TextPayload(StandardCharsets.UTF_8.decode(buffer).toString());
                } finally {
                    SharedMemory.unmap(buffer);
                }
            } catch (ErrnoException error) {
                throw new BadParcelableException(error);
            }
        }

        @Override
        public TextPayload[] newArray(int size) {
            return new TextPayload[size];
        }
    };
}
