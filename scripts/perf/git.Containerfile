# The baseline grove is measured against: plain git over smart HTTP (git http-backend as a CGI
# behind lighttpd), checking every object it receives as grove does. Built on the image grove
# itself runs on, which the server already has.
FROM docker.io/library/node:22-bookworm-slim
RUN apt-get update \
 && apt-get install -y --no-install-recommends git lighttpd \
 && rm -rf /var/lib/apt/lists/* \
 && git config --system receive.fsckObjects true \
 && git config --system transfer.fsckObjects true \
 && git config --system http.receivepack true \
 && mkdir -p /srv/git
COPY lighttpd.conf /etc/lighttpd/perf.conf
CMD ["lighttpd", "-D", "-f", "/etc/lighttpd/perf.conf"]
