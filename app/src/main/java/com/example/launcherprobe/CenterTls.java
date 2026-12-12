package com.example.launcherprobe;

import android.annotation.SuppressLint;

import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.security.KeyStore;
import java.security.cert.Certificate;
import java.security.cert.CertificateException;
import java.security.cert.CertificateFactory;
import java.security.cert.X509Certificate;
import java.util.Arrays;
import java.util.Collection;

import javax.net.ssl.SSLContext;
import javax.net.ssl.TrustManager;
import javax.net.ssl.TrustManagerFactory;
import javax.net.ssl.X509TrustManager;

import okhttp3.OkHttpClient;

final class CenterTls {
    enum Order { SYSTEM_FIRST, PRIVATE_FIRST }

    private CenterTls() {}

    static void configure(OkHttpClient.Builder builder, String caPem, Order order)
            throws GeneralSecurityException, IOException {
        X509TrustManager manager = trustManager(caPem, order);
        SSLContext context = SSLContext.getInstance("TLS");
        context.init(null, new TrustManager[]{manager}, null);
        builder.sslSocketFactory(context.getSocketFactory(), manager);
    }

    static X509TrustManager trustManager(String caPem, Order order)
            throws GeneralSecurityException, IOException {
        Collection<? extends Certificate> certificates = CertificateFactory.getInstance("X.509")
                .generateCertificates(new ByteArrayInputStream(caPem.getBytes(StandardCharsets.UTF_8)));
        if (certificates.isEmpty()) throw new IllegalArgumentException("空 CA");
        KeyStore store = KeyStore.getInstance(KeyStore.getDefaultType());
        store.load(null, null);
        int index = 0;
        for (Certificate certificate : certificates) {
            store.setCertificateEntry("ca-" + index++, certificate);
        }
        return new CenterTrustManager(managerFor(store), managerFor(null), order);
    }

    private static X509TrustManager managerFor(KeyStore store) throws GeneralSecurityException {
        TrustManagerFactory factory = TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm());
        factory.init(store);
        for (TrustManager manager : factory.getTrustManagers()) {
            if (manager instanceof X509TrustManager) return (X509TrustManager) manager;
        }
        throw new GeneralSecurityException("缺少 X509TrustManager");
    }

    // 静态网络安全配置无法加载用户配对时指定的 CA。服务端链必须通过平台默认或私有库的完整校验，客户端链只交平台默认库。
    @SuppressLint("CustomX509TrustManager")
    private static final class CenterTrustManager implements X509TrustManager {
        private final X509TrustManager system;
        private final X509TrustManager first;
        private final X509TrustManager second;

        CenterTrustManager(X509TrustManager custom, X509TrustManager system, Order order) {
            this.system = system;
            first = order == Order.PRIVATE_FIRST ? custom : system;
            second = order == Order.PRIVATE_FIRST ? system : custom;
        }

        @Override public void checkClientTrusted(X509Certificate[] chain, String authType)
                throws CertificateException {
            system.checkClientTrusted(chain, authType);
        }

        @Override public void checkServerTrusted(X509Certificate[] chain, String authType)
                throws CertificateException {
            try {
                first.checkServerTrusted(chain, authType);
            } catch (CertificateException untrusted) {
                second.checkServerTrusted(chain, authType);
            }
        }

        @Override public X509Certificate[] getAcceptedIssuers() {
            X509Certificate[] a = first.getAcceptedIssuers();
            X509Certificate[] b = second.getAcceptedIssuers();
            X509Certificate[] all = Arrays.copyOf(a, a.length + b.length);
            System.arraycopy(b, 0, all, a.length, b.length);
            return all;
        }
    }
}
