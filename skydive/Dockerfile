# Skydive with a throw-away XFCE desktop to work on, and what it needs to work on an Android phone. Context: this directory.
FROM docker.io/library/node:22.23.3-trixie-slim@sha256:154ba2f4d6fec323d28e4f4bb86bba4677f1223391a1979cf521304e03a98dfa AS android
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl unzip
WORKDIR /android
RUN curl -fsSL --retry 3 -o pt.zip https://dl.google.com/android/repository/platform-tools_r37.0.1-linux.zip \
 && echo "d230f13842f60f782a8645f9c813f8f845bf36089ea7289f28c48f17979313f1  pt.zip" | sha256sum -c - && unzip -q pt.zip platform-tools/adb \
 && curl -fsSL --retry 3 -o scrcpy-server https://github.com/Genymobile/scrcpy/releases/download/v5.2/scrcpy-server-v5.2 \
 && echo "24c077cb675b72adfa759e9d46a561585201a999fba172e196de85c71aae7e56  scrcpy-server" | sha256sum -c -

FROM docker.io/library/node:22.23.3-trixie-slim@sha256:154ba2f4d6fec323d28e4f4bb86bba4677f1223391a1979cf521304e03a98dfa
# the slim image leaves translations out; the desktop is Chinese
RUN rm -f /etc/dpkg/dpkg.cfg.d/docker \
 && apt-get update && apt-get install -y --no-install-recommends \
      xvfb xdotool ffmpeg tini dbus curl locales fonts-dejavu-core fonts-wqy-zenhei adwaita-icon-theme librsvg2-common \
      xfce4-session xfce4-panel xfce4-settings xfdesktop4 xfwm4 xfce4-appfinder xfce4-terminal thunar xterm \
 && rm -rf /var/lib/apt/lists/* \
 && sed -i 's/^# *zh_CN.UTF-8/zh_CN.UTF-8/' /etc/locale.gen && locale-gen
COPY --from=android /android/platform-tools/adb /usr/local/bin/adb
COPY --from=android /android/scrcpy-server /opt/scrcpy-server
RUN chmod 644 /opt/scrcpy-server
ENV LANG=zh_CN.UTF-8 OUT_DIR=/work ADB_MDNS=0
WORKDIR /app
COPY . .
RUN cp xfce/*.xml /etc/xdg/xfce4/xfconf/xfce-perchannel-xml/ && install -d -o node /work && install -d -m 1777 /tmp/.X11-unix
USER node
ENTRYPOINT ["tini", "--", "/app/desktop.sh"]
CMD ["node", "server.js"]
