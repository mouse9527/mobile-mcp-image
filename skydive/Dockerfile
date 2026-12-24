# Skydive with a throw-away XFCE desktop to work on. Context: this directory.
FROM docker.io/library/node:22.23.3-trixie-slim@sha256:154ba2f4d6fec323d28e4f4bb86bba4677f1223391a1979cf521304e03a98dfa
# the slim image leaves translations out; the desktop is Chinese
RUN rm -f /etc/dpkg/dpkg.cfg.d/docker \
 && apt-get update && apt-get install -y --no-install-recommends \
      xvfb xdotool ffmpeg tini dbus curl locales fonts-dejavu-core fonts-wqy-zenhei adwaita-icon-theme librsvg2-common \
      xfce4-session xfce4-panel xfce4-settings xfdesktop4 xfwm4 xfce4-appfinder xfce4-terminal thunar xterm \
 && rm -rf /var/lib/apt/lists/* \
 && sed -i 's/^# *zh_CN.UTF-8/zh_CN.UTF-8/' /etc/locale.gen && locale-gen
ENV LANG=zh_CN.UTF-8 OUT_DIR=/work
WORKDIR /app
COPY . .
RUN cp xfce/*.xml /etc/xdg/xfce4/xfconf/xfce-perchannel-xml/ && install -d -o node /work && install -d -m 1777 /tmp/.X11-unix
USER node
ENTRYPOINT ["tini", "--", "/app/desktop.sh"]
CMD ["node", "server.js"]
