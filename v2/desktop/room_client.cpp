#include "room_client.h"
#include "diagnostic_log.h"
#include <QCryptographicHash>
#include <QDateTime>
#include <QHostAddress>
#include <QJsonDocument>
#include <QPointer>
#include <QRandomGenerator>
#include <QRegularExpression>
#include <QSslError>
#include <QUrlQuery>
#include <QUuid>
#include <algorithm>
#include <cmath>
#include <cstring>
namespace wp {
namespace {
constexpr qint64 heartbeatGraceMs = 5000;
constexpr qint64 reconnectGraceMs = 3000;

QString uuid() {
  return QUuid::createUuid().toString(QUuid::WithoutBraces);
}
QString secret() {
  QByteArray bytes(32, '\0');
  for (int i = 0; i < 32; i += 4) {
    const auto n = QRandomGenerator::system()->generate();
    std::memcpy(bytes.data() + i, &n, 4);
  }
  return QString::fromLatin1(bytes.toBase64(QByteArray::Base64UrlEncoding | QByteArray::OmitTrailingEquals));
}
QString roomKey(const QString &server, const QString &id) {
  return QString::fromLatin1(
      QCryptographicHash::hash((server + QLatin1Char('/') + id).toUtf8(), QCryptographicHash::Sha256)
          .toHex());
}
QUrl endpoint(const QJsonObject &credential, const QString &suffix = {}) {
  return QUrl(credential.value(QStringLiteral("server")).toString() + QStringLiteral("/v2/rooms/") +
              credential.value(QStringLiteral("roomId")).toString() + suffix);
}
bool capability(const QString &value) {
  return QRegularExpression(QStringLiteral("^[A-Za-z0-9_-]{43}$")).match(value).hasMatch();
}
bool roomId(const QString &value) {
  return !QUuid(value).isNull();
}
QJsonArray tlsErrorCodes(const QList<QSslError> &errors) {
  QJsonArray codes;
  for (const auto &error : errors)
    if (codes.size() < 16)
      codes.append(int(error.error()));
  return codes;
}
qint64 seriesRetryDelay(const QNetworkReply &reply) {
  const auto status = reply.attribute(QNetworkRequest::HttpStatusCodeAttribute).toInt();
  if (status != 429 && status != 503)
    return 0;
  const auto header = reply.rawHeader("Retry-After");
  bool numeric;
  const auto seconds = header.toLongLong(&numeric);
  if (numeric)
    return 1000 * std::clamp<qint64>(seconds, 1, 1800);
  const auto date = QDateTime::fromString(QString::fromLatin1(header), Qt::RFC2822Date);
  if (date.isValid())
    return std::clamp<qint64>(QDateTime::currentDateTimeUtc().msecsTo(date), 1000, 30 * 60000);
  return status == 429 ? 60000 : 0;
}
} // namespace
RoomClient::RoomClient(LocalStore &store, QObject *parent) : QObject(parent), store_(store), network_(this) {
  clock_.start();
  epoch_ = QDateTime::currentMSecsSinceEpoch();
  commandSequence_ = store_.setting(QStringLiteral("commandSequence"), 0).toInteger();
  seriesFallbackEnabled_ = store_.setting(QStringLiteral("seriesFallbackEnabled"), true).toBool();
  connect(&timer_, &QTimer::timeout, this, &RoomClient::tick);
  timer_.start(500);
}
RoomClient::~RoomClient() {
  timer_.stop();
  for (auto &[key, c] : connections_)
    if (c->socket) {
      disconnect(c->socket.get(), nullptr, this, nullptr);
      c->socket->abort();
    }
}
void RoomClient::shutdown() {
  stopping_ = true;
  timer_.stop();
  for (auto &[_, c] : connections_) {
    c->terminal = true;
    c->online = false;
    c->fresh = false;
    if (c->socket)
      c->socket->close();
  }
  for (auto *reply : network_.findChildren<QNetworkReply *>())
    reply->abort();
}
qint64 RoomClient::now() const {
  return epoch_ + clock_.elapsed();
}
RoomClient::Connection &RoomClient::connection(const QString &key) const {
  auto it = connections_.find(key);
  if (it == connections_.end())
    throw AppError(QStringLiteral("ROOM_MISSING"),
                   QStringLiteral("This room is no longer saved on this device."));
  return *it->second;
}
QUrl RoomClient::validateServer(const QString &text) {
  QUrl url(text.trimmed());
  QHostAddress address;
  const bool loopback = url.host().compare(QStringLiteral("localhost"), Qt::CaseInsensitive) == 0 ||
                        (address.setAddress(url.host()) && address.isLoopback());
  if (!url.isValid() || url.host().isEmpty() || !url.userInfo().isEmpty() || url.hasQuery() ||
      url.hasFragment() || (!url.path().isEmpty() && url.path() != QStringLiteral("/")) ||
      (url.scheme() != QStringLiteral("https") && !(url.scheme() == QStringLiteral("http") && loopback)))
    throw AppError(QStringLiteral("COORDINATOR_URL"),
                   QStringLiteral("Use the coordinator's HTTPS address. Plain HTTP is allowed only for local "
                                  "development on loopback."));
  url.setPath(QString());
  return url;
}
void RoomClient::request(const QUrl &url, const QByteArray &token, const QJsonObject *body, Reply callback,
                         const QString &operation, const QByteArray &parent) {
  QNetworkRequest request(url);
  request.setRawHeader("X-WatchPair-Protocol", "2");
  request.setRawHeader("Accept", "application/json");
  request.setAttribute(QNetworkRequest::RedirectPolicyAttribute, QNetworkRequest::ManualRedirectPolicy);
  const bool seriesPreview = url.path().endsWith(QStringLiteral("/series/preview"));
  if (seriesPreview) {
    request.setRawHeader("X-WatchPair-Series-Lookup", "1");
    request.setRawHeader("X-WatchPair-Series-Interactive", "1");
  }
  const bool torrentMetadata = !operation.isEmpty();
  const auto span = TraceSpan::start(torrentMetadata ? "desktop.torrent.metadata" : "desktop.coordinator.request", true, parent);
  if (const auto header = span.traceparent(); !header.isEmpty())
    request.setRawHeader("traceparent", header);
  span.attribute("http.request.method", body ? QStringLiteral("POST") : QStringLiteral("GET"));
  request.setTransferTimeout(torrentMetadata ? 5000 : seriesPreview ? 30000 : 15000);
  if (!token.isEmpty())
    request.setRawHeader("Authorization", "Bearer " + token);
  QNetworkReply *reply;
  if (body) {
    request.setHeader(QNetworkRequest::ContentTypeHeader, QStringLiteral("application/json"));
    reply = network_.post(request, QJsonDocument(*body).toJson(QJsonDocument::Compact));
  } else
    reply = network_.get(request);
  traceHttp(reply, QStringLiteral("coordinator"), operation, span);
  if (torrentMetadata)
    QTimer::singleShot(7000, reply, [reply] {
      if (reply->isRunning())
        reply->abort();
    });
  connect(reply, &QNetworkReply::readyRead, this, [reply, torrentMetadata] {
    if (reply->bytesAvailable() > (torrentMetadata ? 3 : 16) * 1024 * 1024)
      reply->abort();
  });
  connect(reply, &QNetworkReply::finished, this, [this, reply, callback = std::move(callback)] {
    if (stopping_) {
      reply->deleteLater();
      return;
    }
    const auto status = reply->attribute(QNetworkRequest::HttpStatusCodeAttribute).toInt();
    const auto object = QJsonDocument::fromJson(reply->readAll()).object();
    const auto error = object.value(QStringLiteral("error")).toObject();
    reply->deleteLater();
    if (status >= 200 && status < 300 && reply->error() == QNetworkReply::NoError && !object.isEmpty())
      callback(object, status, {}, {});
    else
      callback(
          {}, status,
          error.value(QStringLiteral("code"))
              .toString(status ? QStringLiteral("COORDINATOR_RESPONSE") : QStringLiteral("CONNECTION_LOST")),
          error.value(QStringLiteral("message"))
              .toString(
                  QStringLiteral("Could not reach the coordinator securely. Check its address, connection, "
                                 "and certificate; the pending operation can be retried.")));
  });
}
void RoomClient::traceHttp(QNetworkReply *reply, const QString &route, const QString &operation, TraceSpan span) {
  const auto started = now();
  span.attribute("watchpair.network.route", route);
  connect(reply, &QNetworkReply::sslErrors, this, [this, route, operation, span](const QList<QSslError> &errors) {
    auto fields = span.diagnosticFields();
    fields.insert(QStringLiteral("route"), route);
    fields.insert(QStringLiteral("tlsErrors"), tlsErrorCodes(errors));
    if (!errors.isEmpty())
      span.attribute("watchpair.tls.error_code", int(errors.first().error()));
    span.error("tls_certificate");
    emit trace(QStringLiteral("HTTP_TLS"), operation, fields);
  });
  connect(reply, &QNetworkReply::finished, this, [this, reply, route, operation, started, span] {
    const auto status = reply->attribute(QNetworkRequest::HttpStatusCodeAttribute).toInt();
    if (status)
      span.attribute("http.response.status_code", status);
    if (reply->error() != QNetworkReply::NoError) {
      span.attribute("watchpair.qt.network_error", int(reply->error()));
      span.error(reply->error() == QNetworkReply::SslHandshakeFailedError ? "tls_handshake" :
                 status >= 400 ? "http_response" : "network_error");
    }
    span.end();
    if (stopping_)
      return;
    if (operation.isEmpty() && status >= 200 && status < 300 && reply->error() == QNetworkReply::NoError)
      return;
    auto fields = span.diagnosticFields();
    fields.insert(QStringLiteral("route"), route);
    fields.insert(QStringLiteral("httpStatus"), status);
    fields.insert(QStringLiteral("networkError"), int(reply->error()));
    fields.insert(QStringLiteral("elapsedMs"), now() - started);
    if (route == QStringLiteral("coordinator"))
      fields.insert(QStringLiteral("requestId"), QString::fromLatin1(reply->rawHeader("X-WatchPair-Request-Id")));
    emit trace(QStringLiteral("HTTP_RESULT"), operation, fields);
  });
}
void RoomClient::loadTorrentMetadata(const QString &key, const QString &hash, const QString &operation,
                                     QObject *context, std::function<void(QByteArray)> callback, const QByteArray &parent) {
  if (!connected(key) || stopping_) {
    callback({});
    return;
  }
  const auto credential = connection(key).credential;
  const auto token = credential.value(QStringLiteral("token")).toString().toLatin1();
  const QPointer<QObject> guard(context);
  request(endpoint(credential, QStringLiteral("/torrent-metadata/") + hash), token, nullptr,
          [this, key, token, guard, callback = std::move(callback)](QJsonObject result, int, const QString &code,
                                                                    const QString &) {
            if (!guard)
              return;
            const auto it = connections_.find(key);
            const auto encoded = result.value(QStringLiteral("metadata")).toString();
            constexpr int maxBytes = 2 * 1024 * 1024;
            if (!code.isEmpty() || it == connections_.end() ||
                it->second->credential.value(QStringLiteral("token")).toString().toLatin1() != token ||
                encoded.size() > 4 * ((maxBytes + 2) / 3)) {
              callback({});
              return;
            }
            auto decoded = QByteArray::fromBase64Encoding(encoded.toLatin1(), QByteArray::AbortOnBase64DecodingErrors);
            callback(decoded && decoded.decoded.size() <= maxBytes ? std::move(decoded.decoded) : QByteArray());
          }, operation, parent);
}
void RoomClient::probeSeriesFollows(const QString &key) {
  if (!connected(key) || stopping_)
    return;
  auto &c = connection(key);
  if (c.seriesProbePending || now() < c.seriesProbeAfter)
    return;
  c.seriesProbePending = true;
  const auto token = c.credential.value(QStringLiteral("token"));
  const auto url = QUrl(c.credential.value(QStringLiteral("server")).toString() + QStringLiteral("/v2/version"));
  request(url, {}, nullptr,
          [this, key, token](const QJsonObject &result, int, const QString &code, const QString &) {
            const auto it = connections_.find(key);
            if (it == connections_.end() || it->second->credential.value(QStringLiteral("token")) != token)
              return;
            auto &c = *it->second;
            c.seriesProbePending = false;
            c.seriesProbeAfter = now() + (code.isEmpty() ? 300000 : 30000);
            if (code.isEmpty()) {
              const bool available = result.value(QStringLiteral("seriesFollows")).toBool();
              const bool fromEntry = available && result.value(QStringLiteral("seriesFollowFromEntry")).toBool();
              const bool pending = available && result.value(QStringLiteral("seriesPendingFollows")).toBool();
              const bool interactive = available && result.value(QStringLiteral("seriesInteractive")).toBool();
              const bool season = available && result.value(QStringLiteral("seriesSeasonFromWatched")).toBool();
              if (c.seriesAvailable != available || c.seriesEntryAvailable != fromEntry ||
                  c.seriesPendingAvailable != pending || c.seriesInteractive != interactive ||
                  c.seriesSeasonFromWatched != season) {
                c.seriesAvailable = available;
                c.seriesEntryAvailable = fromEntry;
                c.seriesPendingAvailable = pending;
                c.seriesInteractive = interactive;
                c.seriesSeasonFromWatched = season;
                emit seriesCapabilityChanged(key);
              }
            }
          });
}
bool RoomClient::seriesFollowsAvailable(const QString &key) const {
  const auto it = connections_.find(key);
  return it != connections_.end() && it->second->seriesAvailable;
}
bool RoomClient::seriesFollowFromEntryAvailable(const QString &key) const {
  const auto it = connections_.find(key);
  return it != connections_.end() && it->second->seriesEntryAvailable;
}
bool RoomClient::seriesPendingFollowsAvailable(const QString &key) const {
  const auto it = connections_.find(key);
  return it != connections_.end() && it->second->seriesPendingAvailable;
}
bool RoomClient::seriesInteractiveAvailable(const QString &key) const {
  const auto it = connections_.find(key);
  return it != connections_.end() && it->second->seriesInteractive;
}
bool RoomClient::seriesSeasonFromWatchedAvailable(const QString &key) const {
  const auto it = connections_.find(key);
  return it != connections_.end() && it->second->seriesSeasonFromWatched;
}
void RoomClient::seriesRequest(const QString &key, const QString &suffix, const QJsonObject *body,
                               QObject *context, SeriesReply callback) {
  if (!connected(key) || stopping_) {
    callback({}, tr("Connect to the room to manage series follows."));
    return;
  }
  const auto credential = connection(key).credential;
  const auto token = credential.value(QStringLiteral("token")).toString().toUtf8();
  const QPointer<QObject> guard(context);
  request(endpoint(credential, QStringLiteral("/series") + suffix), token, body,
          [this, key, token, guard, callback = std::move(callback)](QJsonObject result, int,
                                                                    const QString &code,
                                                                    const QString &message) {
            if (!guard)
              return;
            const auto it = connections_.find(key);
            if (it == connections_.end() || it->second->credential.value(QStringLiteral("token")).toString().toUtf8() != token) {
              callback({}, tr("Room access changed. Reopen series follows to continue."));
              return;
            }
            callback(std::move(result), code.isEmpty() ? QString() : message);
          });
}
void RoomClient::loadSeriesFollows(const QString &key, QObject *context, SeriesReply callback) {
  seriesRequest(key, {}, nullptr, context, std::move(callback));
}
void RoomClient::loadSeriesSeason(const QString &key, int year, const QString &season, QObject *context,
                                 SeriesReply callback) {
  QUrlQuery query;
  query.addQueryItem(QStringLiteral("year"), QString::number(year));
  query.addQueryItem(QStringLiteral("season"), season);
  seriesRequest(key, QStringLiteral("/season?") + query.toString(QUrl::FullyEncoded), nullptr, context,
                std::move(callback));
}
void RoomClient::previewSeriesFollow(const QString &key, const QJsonObject &body, QObject *context,
                                    SeriesReply callback) {
  seriesRequest(key, QStringLiteral("/preview"), &body, context, std::move(callback));
}
void RoomClient::createSeriesFollow(const QString &key, const QJsonObject &body, QObject *context,
                                    SeriesReply callback) {
  seriesRequest(key, {}, &body, context, std::move(callback));
}
void RoomClient::seriesFollowAction(const QString &key, const QString &id, const QJsonObject &body,
                                    QObject *context, SeriesReply callback) {
  if (QUuid(id).isNull()) {
    callback({}, tr("This follow has an invalid identifier."));
    return;
  }
  seriesRequest(key, QStringLiteral("/") + id + QStringLiteral("/actions"), &body, context,
                std::move(callback));
}
void RoomClient::setSeriesFallbackEnabled(bool enabled) {
  if (seriesFallbackEnabled_ == enabled)
    return;
  store_.setSetting(QStringLiteral("seriesFallbackEnabled"), enabled);
  seriesFallbackEnabled_ = enabled;
  for (auto &[_, connection] : connections_)
    syncSeriesPreference(*connection);
  if (!enabled)
    for (auto *reply : seriesMetadataJobs_.values())
      reply->abort();
}
void RoomClient::syncSeriesPreference(Connection &connection) {
  if (stopping_ || !connection.seriesPreferenceSupported ||
      connection.seriesAdvertised == seriesFallbackEnabled_ ||
      !connection.socket || connection.socket->state() != QAbstractSocket::ConnectedState)
    return;
  const QJsonObject message{{QStringLiteral("type"), QStringLiteral("series.preference")},
                            {QStringLiteral("enabled"), seriesFallbackEnabled_}};
  const auto bytes = QJsonDocument(message).toJson(QJsonDocument::Compact);
  if (connection.socket->sendTextMessage(QString::fromUtf8(bytes)) > 0)
    connection.seriesAdvertised = seriesFallbackEnabled_;
}
void RoomClient::provideSeriesResponse(const QString &key, quint64 epoch, const QJsonObject &event) {
  constexpr qint64 maxResponse = 2 * 1024 * 1024;
  const auto requestId = event.value(QStringLiteral("requestId")).toString();
  const auto requestUuid = QUuid(requestId);
  if (requestUuid.isNull() || requestUuid.toString(QUuid::WithoutBraces) != requestId ||
      seriesMetadataJobs_.contains(requestId) || stopping_)
    return;
  const auto failed = [this, key, epoch, requestId, report = event.value(QStringLiteral("reportFailure")).toBool()]
      (qint64 retryAfter = 0) {
    const auto it = connections_.find(key);
    if (report && !stopping_ && it != connections_.end() && it->second->epoch == epoch && connected(key)) {
      QJsonObject message{{QStringLiteral("type"), QStringLiteral("series.failed")}, {QStringLiteral("requestId"), requestId}};
      if (retryAfter)
        message.insert(QStringLiteral("retryAfterMs"), retryAfter);
      it->second->socket->sendTextMessage(QString::fromUtf8(QJsonDocument(message).toJson(QJsonDocument::Compact)));
    }
  };
  if (!seriesFallbackEnabled_ || seriesMetadataJobs_.size() >= 2) {
    failed();
    return;
  }

  // Only this fixed public origin can receive a fallback fetch. The room token
  // goes to the saved coordinator when we submit the response.
  const bool metadata = event.value(QStringLiteral("type")).toString() == QStringLiteral("series.metadata");
  const auto kind = event.value(QStringLiteral("kind")).toString();
  QUrl url;
  QByteArray accept;
  if (metadata || kind == QStringLiteral("listing")) {
    const auto listingId = event.value(QStringLiteral("listingId")).toInteger();
    if (listingId > 0 && listingId <= 999999999999LL) {
      url = QUrl((metadata ? QStringLiteral("https://nyaa.si/download/%1.torrent")
                          : QStringLiteral("https://nyaa.si/view/%1")).arg(listingId));
      accept = metadata ? QByteArrayLiteral("application/x-bittorrent") : QByteArrayLiteral("text/html");
    }
  } else if (kind == QStringLiteral("search")) {
    const auto query = event.value(QStringLiteral("query")).toString().trimmed();
    const auto uploader = event.value(QStringLiteral("uploader")).toString();
    static const QRegularExpression uploaderPattern(QStringLiteral("^[a-zA-Z0-9_-]{1,64}$"));
    if (!query.isEmpty() && query.size() <= 160 && (uploader.isEmpty() || uploaderPattern.match(uploader).hasMatch())) {
      url = QUrl(QStringLiteral("https://nyaa.si/?page=rss&c=1_2&q=") + QString::fromLatin1(QUrl::toPercentEncoding(query)) +
                 (uploader.isEmpty() ? QString() : QStringLiteral("&u=") + uploader), QUrl::StrictMode);
      accept = QByteArrayLiteral("application/rss+xml,application/xml");
    }
  }
  if (url.isEmpty() || !url.isValid()) {
    failed();
    return;
  }
  QNetworkRequest request(url);
  request.setAttribute(QNetworkRequest::RedirectPolicyAttribute, QNetworkRequest::ManualRedirectPolicy);
  request.setAttribute(QNetworkRequest::CookieLoadControlAttribute, QNetworkRequest::Manual);
  request.setAttribute(QNetworkRequest::CookieSaveControlAttribute, QNetworkRequest::Manual);
  request.setRawHeader("Accept", accept);
  request.setRawHeader("User-Agent", "WatchPair/2 series follows");
  const int timeout = std::clamp(event.value(QStringLiteral("timeoutMs")).toInt(12000), 1000, 12000);
  request.setTransferTimeout(timeout);
  request.setPriority(QNetworkRequest::LowPriority);
  auto *reply = network_.get(request);
  const auto span = TraceSpan::start("desktop.series.origin", true, event.value(QStringLiteral("traceparent")).toString().toLatin1());
  traceHttp(reply, QStringLiteral("nyaa"), requestId, span);
  seriesMetadataJobs_.insert(requestId, reply);
  connect(reply, &QNetworkReply::readyRead, this, [reply] {
    if (reply->bytesAvailable() > maxResponse)
      reply->abort();
  });
  QTimer::singleShot(timeout < 12000 ? timeout : 18000, reply, [reply] {
    if (reply->isRunning())
      reply->abort();
  });
  connect(reply, &QNetworkReply::finished, this, [this, reply, key, epoch, requestId, metadata, failed, span] {
    reply->deleteLater();
    const auto it = connections_.find(key);
    if (stopping_ || !seriesFallbackEnabled_ || it == connections_.end() || it->second->epoch != epoch ||
        !connected(key) ||
        reply->error() != QNetworkReply::NoError ||
        reply->attribute(QNetworkRequest::HttpStatusCodeAttribute).toInt() != 200 ||
        reply->bytesAvailable() <= 0 || reply->bytesAvailable() > maxResponse) {
      seriesMetadataJobs_.remove(requestId);
      failed(seriesRetryDelay(*reply));
      return;
    }
    const auto &credential = it->second->credential;
    const auto path = metadata ? QStringLiteral("/series/metadata/") : QStringLiteral("/series/lookup/");
    QNetworkRequest deliver(endpoint(credential, path + requestId));
    deliver.setAttribute(QNetworkRequest::RedirectPolicyAttribute, QNetworkRequest::ManualRedirectPolicy);
    deliver.setRawHeader("X-WatchPair-Protocol", "2");
    deliver.setRawHeader("Authorization", "Bearer " + credential.value(QStringLiteral("token")).toString().toUtf8());
    deliver.setHeader(QNetworkRequest::ContentTypeHeader, metadata ? QStringLiteral("application/vnd.watchpair.torrent")
                                                                    : QStringLiteral("application/vnd.watchpair.nyaa"));
    deliver.setTransferTimeout(12000);
    const auto submissionSpan = TraceSpan::start("desktop.series.submit", true, span.traceparent());
    if (const auto header = submissionSpan.traceparent(); !header.isEmpty())
      deliver.setRawHeader("traceparent", header);
    auto *submission = network_.post(deliver, reply->readAll());
    traceHttp(submission, QStringLiteral("coordinator"), requestId, submissionSpan);
    seriesMetadataJobs_.insert(requestId, submission);
    connect(submission, &QNetworkReply::finished, this, [this, submission, requestId, failed] {
      submission->deleteLater();
      seriesMetadataJobs_.remove(requestId);
      if (submission->error() != QNetworkReply::NoError)
        failed();
    });
  });
}
void RoomClient::restore() {
  for (const auto value : store_.all(QStringLiteral("room-private"))) {
    try {
      install(value.toObject());
    } catch (const AppError &e) {
      emit error({}, e.code(), e.message(), {});
    }
  }
  for (const auto value : store_.all(QStringLiteral("entry-request"))) {
    try {
      retryEntry(value.toObject().value(QStringLiteral("id")).toString());
    } catch (const AppError &e) {
      emit error({}, e.code(), e.message(), {});
    }
  }
}
void RoomClient::install(const QJsonObject &value) {
  const auto id = value.value(QStringLiteral("roomId")).toString();
  const auto server = validateServer(value.value(QStringLiteral("server")).toString()).toString();
  if (!roomId(id) || !capability(value.value(QStringLiteral("token")).toString()) ||
      !roomId(value.value(QStringLiteral("memberId")).toString()))
    throw AppError(
        QStringLiteral("ROOM_CREDENTIAL"),
        QStringLiteral(
            "The saved room credential is incomplete. Join again or use the private recovery link."));
  const auto key = roomKey(server, id);
  auto it = connections_.find(key);
  if (it != connections_.end()) {
    if (it->second->credential.value(QStringLiteral("token")) != value.value(QStringLiteral("token"))) {
      store_.transaction([&] {
        for (auto item : store_.find(QStringLiteral("room-command"), QStringLiteral("room"), key)) {
          auto row = item.toObject();
          if (row.value(QStringLiteral("state")).toString() == QStringLiteral("pending")) {
            row.insert(QStringLiteral("state"), QStringLiteral("credential-replaced"));
            store_.put(QStringLiteral("room-command"), row.value(QStringLiteral("id")).toString(), row);
          }
        }
      });
    }
    if (it->second->socket) {
      disconnect(it->second->socket.get(), nullptr, this, nullptr);
      it->second->socket->abort();
    }
    connections_.erase(it);
  }
  auto c = std::make_unique<Connection>();
  c->credential = value;
  c->credential.insert(QStringLiteral("key"), key);
  c->snapshot = store_.get(QStringLiteral("room-cache"), key);
  connections_.emplace(key, std::move(c));
  emit roomAdded(key);
  begin(key);
}
QString RoomClient::create(const QString &server, const QString &name, const QString &member) {
  const auto origin = validateServer(server).toString(), op = uuid();
  store_.put(QStringLiteral("entry-request"), op,
             {{QStringLiteral("id"), op},
              {QStringLiteral("type"), QStringLiteral("create")},
              {QStringLiteral("server"), origin},
              {QStringLiteral("body"), QJsonObject{{QStringLiteral("name"), name},
                                                   {QStringLiteral("memberName"), member},
                                                   {QStringLiteral("retryKey"), secret()}}}});
  retryEntry(op);
  return op;
}
QString RoomClient::join(const QString &link, const QString &name) {
  QUrl url(link.trimmed());
  QString server, id, invite, recovery;
  if (url.scheme() == QStringLiteral("watchpair")) {
    const QUrlQuery query(url);
    server = query.queryItemValue(QStringLiteral("server"), QUrl::FullyDecoded);
    id = query.queryItemValue(QStringLiteral("room"));
  } else {
    server = url.adjusted(QUrl::RemovePath | QUrl::RemoveQuery | QUrl::RemoveFragment).toString();
    const auto path = url.path().split(QLatin1Char('/'), Qt::SkipEmptyParts);
    if (path.size() == 2 && path[0] == QStringLiteral("r"))
      id = path[1];
  }
  server = validateServer(server).toString();
  QUrlQuery fragment(url.fragment());
  invite = fragment.queryItemValue(QStringLiteral("invite"));
  recovery = fragment.queryItemValue(QStringLiteral("recovery"));
  if (!roomId(id) || (capability(invite) == capability(recovery)))
    throw AppError(
        QStringLiteral("INVITE_LINK"),
        QStringLiteral(
            "Paste a complete WatchPair invite or private recovery link, including its fragment."));
  const auto op = uuid();
  const bool recover = capability(recovery);
  QJsonObject body{{QStringLiteral("retryKey"), secret()}};
  if (recover)
    body.insert(QStringLiteral("recovery"), recovery);
  else {
    body.insert(QStringLiteral("invite"), invite);
    body.insert(QStringLiteral("name"), name);
  }
  store_.put(QStringLiteral("entry-request"), op,
             {{QStringLiteral("id"), op},
              {QStringLiteral("type"), recover ? QStringLiteral("recover") : QStringLiteral("join")},
              {QStringLiteral("server"), server},
              {QStringLiteral("roomId"), id},
              {QStringLiteral("body"), body}});
  retryEntry(op);
  return op;
}
void RoomClient::retryEntry(const QString &op) {
  if (entering_.contains(op))
    return;
  const auto row = store_.get(QStringLiteral("entry-request"), op);
  if (row.isEmpty())
    throw AppError(QStringLiteral("ENTRY_MISSING"),
                   QStringLiteral("This join attempt has already finished."));
  const auto server = validateServer(row.value(QStringLiteral("server")).toString()).toString(),
             type = row.value(QStringLiteral("type")).toString();
  const auto path = type == QStringLiteral("create")
                        ? QStringLiteral("/v2/rooms")
                        : QStringLiteral("/v2/rooms/") + row.value(QStringLiteral("roomId")).toString() +
                              QLatin1Char('/') + type;
  const auto body = row.value(QStringLiteral("body")).toObject();
  entering_.insert(op);
  request(QUrl(server + path), {}, &body,
          [this, op, server, row](QJsonObject result, int status, QString code, QString message) {
            entering_.remove(op);
            if (!code.isEmpty()) {
              if (status >= 400 && status < 500 && status != 429) {
                try {
                  store_.remove(QStringLiteral("entry-request"), op);
                } catch (...) {
                }
              }
              emit error({}, code, message, op);
              return;
            }
            try {
              const auto id = result.value(QStringLiteral("roomId")).toString();
              const auto key = roomKey(server, id);
              auto value = store_.get(QStringLiteral("room-private"), key);
              for (auto it = result.begin(); it != result.end(); ++it)
                value.insert(it.key(), it.value());
              value.insert(QStringLiteral("server"), server);
              value.insert(QStringLiteral("key"), key);
              if (!roomId(id) || !roomId(value.value(QStringLiteral("memberId")).toString()) ||
                  !capability(value.value(QStringLiteral("token")).toString()))
                throw AppError(QStringLiteral("ROOM_RESPONSE"),
                               QStringLiteral("The coordinator returned an invalid credential."));
              if (row.value(QStringLiteral("type")).toString() == QStringLiteral("join"))
                value.insert(QStringLiteral("invite"),
                             row.value(QStringLiteral("body")).toObject().value(QStringLiteral("invite")));
              store_.transaction([&] {
                store_.put(QStringLiteral("room-private"), key, value);
                store_.remove(QStringLiteral("entry-request"), op);
              });
              install(value);
              emit entered(op, key);
            } catch (const AppError &e) {
              emit error({}, e.code(), e.message(), op);
            }
          });
}
void RoomClient::begin(const QString &key) {
  auto &c = connection(key);
  if (c.terminal)
    return;
  if (c.socket) {
    disconnect(c.socket.get(), nullptr, this, nullptr);
    c.socket->abort();
  }
  c.socket = std::make_unique<QWebSocket>();
  c.socket->setMaxAllowedIncomingMessageSize(16 * 1024 * 1024);
  c.socket->setMaxAllowedIncomingFrameSize(16 * 1024 * 1024);
  const auto epoch = c.epoch = ++connectionEpoch_;
  const bool resuming = canContinuePlayback(key);
  c.online = false;
  c.fresh = false;
  c.socketSnapshotReceived = false;
  if (!resuming) {
    c.bestRtt = 1e20;
    c.clockSamples.clear();
    c.playbackConnectionId.clear();
  }
  c.state = resuming ? QStringLiteral("Reconnecting…") : QStringLiteral("Connecting…");
  QUrl url = endpoint(c.credential, QStringLiteral("/events"));
  url.setScheme(url.scheme() == QStringLiteral("https") ? QStringLiteral("wss") : QStringLiteral("ws"));
  QNetworkRequest request(url);
  request.setRawHeader("X-WatchPair-Protocol", "2");
  request.setRawHeader("X-WatchPair-Playback-Resume", "1");
  if (resuming)
    request.setRawHeader("X-WatchPair-Resume-Connection", c.playbackConnectionId.toLatin1());
  request.setRawHeader("X-WatchPair-Series-Events", "1");
  const auto socketSpan = TraceSpan::start("desktop.coordinator.websocket", true);
  if (const auto header = socketSpan.traceparent(); !header.isEmpty()) {
    request.setRawHeader("traceparent", header);
    request.setRawHeader("X-WatchPair-Trace", "1");
  }
  c.seriesPreferenceSupported = false;
  c.seriesAdvertised = seriesFallbackEnabled_;
  if (c.seriesAdvertised) {
    request.setRawHeader("X-WatchPair-Series-Metadata", "1");
    request.setRawHeader("X-WatchPair-Series-Lookup", "1");
  }
  request.setRawHeader("Authorization",
                       "Bearer " + c.credential.value(QStringLiteral("token")).toString().toLatin1());
  connect(c.socket.get(), &QWebSocket::connected, this, [this, key, epoch, socketSpan] {
    socketSpan.end();
    if (!connections_.contains(key))
      return;
    auto &c = connection(key);
    if (c.epoch != epoch)
      return;
    c.lastContact = now();
    c.attempts = 0;
    c.retryAt = 0;
    c.state = QStringLiteral("Synchronizing…");
    c.socket->sendTextMessage(
        QString::fromUtf8(QJsonDocument(QJsonObject{{QStringLiteral("type"), QStringLiteral("ping")},
                                                    {QStringLiteral("clientTime"), double(now())}})
                              .toJson(QJsonDocument::Compact)));
    emit connectionChanged(key);
  });
  connect(c.socket.get(), &QWebSocket::textMessageReceived, this,
          [this, key, epoch](const QString &text) { message(key, epoch, text); });
  connect(c.socket.get(), &QWebSocket::disconnected, this, [this, key, epoch] {
    if (!connections_.contains(key))
      return;
    auto &c = connection(key);
    if (c.epoch != epoch)
      return;
    const auto code = int(c.socket->closeCode());
    if (code == 1005 || code == 1006)
      allowPlaybackContinuation(c);
    else
      c.playbackContinuationUntil = 0;
    c.online = false;
    c.fresh = false;
    emit trace(QStringLiteral("COORDINATOR_SOCKET_CLOSED"), {},
               {{QStringLiteral("roomRef"), diagnosticRef(key)}, {QStringLiteral("closeCode"), code}});
    c.terminal = c.terminal || code == 4001 || code == 4003 || code == 4004;
    c.state = code == 4001   ? QStringLiteral("Open in another session. Reconnect to take over.")
              : code == 4003 ? QStringLiteral("Room access was revoked. Join with a new invite.")
              : code == 4004 ? QStringLiteral("Room deleted")
                             : QStringLiteral("Disconnected. Reconnecting…");
    c.retryAt = now() + std::min(30000, 1000 * (1 << std::min(5, c.attempts++)));
    emit connectionChanged(key);
    if (code == 4004)
      deleted(key);
  });
  connect(c.socket.get(), &QWebSocket::sslErrors, this, [this, key, socketSpan](const QList<QSslError> &errors) {
    auto fields = socketSpan.diagnosticFields();
    fields.insert(QStringLiteral("roomRef"), diagnosticRef(key));
    fields.insert(QStringLiteral("tlsErrors"), tlsErrorCodes(errors));
    if (!errors.isEmpty())
      socketSpan.attribute("watchpair.tls.error_code", int(errors.first().error()));
    socketSpan.error("tls_certificate");
    socketSpan.end();
    emit trace(QStringLiteral("COORDINATOR_SOCKET_TLS"), {}, fields);
  });
#if QT_VERSION >= QT_VERSION_CHECK(6, 5, 0)
  connect(c.socket.get(), &QWebSocket::errorOccurred, this, [this, key, epoch, socketSpan](QAbstractSocket::SocketError error) {
#else
  connect(c.socket.get(), qOverload<QAbstractSocket::SocketError>(&QWebSocket::error), this,
          [this, key, epoch, socketSpan](QAbstractSocket::SocketError error) {
#endif
    socketSpan.attribute("watchpair.qt.network_error", int(error));
    socketSpan.error("socket_error");
    socketSpan.end();
    if (!connections_.contains(key))
      return;
    auto &c = connection(key);
    if (c.epoch != epoch)
      return;
    emit trace(QStringLiteral("COORDINATOR_SOCKET_ERROR"), {},
               {{QStringLiteral("roomRef"), diagnosticRef(key)}, {QStringLiteral("networkError"), int(error)}});
    c.state = QStringLiteral("Connection failed. Checking coordinator access…");
    emit connectionChanged(key);
    refresh(key);
  });
  c.lastContact = now();
  c.retryAt = now() + 15000;
  c.socket->open(request);
  emit connectionChanged(key);
}
void RoomClient::message(const QString &key, quint64 epoch, const QString &text) {
  try {
    if (!connections_.contains(key))
      return;
    auto &c = connection(key);
    if (c.epoch != epoch)
      return;
    const auto event = QJsonDocument::fromJson(text.toUtf8()).object();
    const auto type = event.value(QStringLiteral("type")).toString();
    if (type == QStringLiteral("pong")) {
      const double sent = event.value(QStringLiteral("clientTime")).toDouble(), rtt = now() - sent;
      if (rtt >= 0 && rtt < 15000 && event.value(QStringLiteral("serverTime")).toDouble() > 0) {
        c.lastContact = now();
        c.clockSamples.append(
            {rtt, event.value(QStringLiteral("serverTime")).toDouble() - (now() + sent) / 2});
        while (c.clockSamples.size() > 30)
          c.clockSamples.removeFirst();
        const auto best = std::min_element(c.clockSamples.begin(), c.clockSamples.end(),
                                           [](const auto &a, const auto &b) { return a.first < b.first; });
        c.bestRtt = best->first;
        c.offset = best->second;
      }
      return;
    }
    if (type == QStringLiteral("error")) {
      const auto e = event.value(QStringLiteral("error")).toObject();
      emit error(key, e.value(QStringLiteral("code")).toString(),
                 e.value(QStringLiteral("message")).toString(), {});
      return;
    }
    if (type == QStringLiteral("deleted")) {
      deleted(key);
      return;
    }
    if (type == QStringLiteral("series.metadata") || type == QStringLiteral("series.lookup")) {
      if (c.fresh)
        provideSeriesResponse(key, epoch, event);
      return;
    }
    if (type == QStringLiteral("series.changed")) {
      const auto result = event.value(QStringLiteral("data")).toObject();
      if (c.fresh && result.value(QStringLiteral("items")).isArray())
        emit seriesFollowsChanged(key, result);
      return;
    }
    const auto data = event.value(QStringLiteral("data")).toObject();
    const auto revision = event.value(QStringLiteral("revision")).toInteger(-1),
               previous = c.snapshot.value(QStringLiteral("revision")).toInteger(-1);
    if (type == QStringLiteral("snapshot")) {
      if (c.fresh && revision < previous)
        return;
      if (event.value(QStringLiteral("seriesPreference")).toBool()) {
        c.seriesPreferenceSupported = true;
        syncSeriesPreference(c);
      }
      apply(key, data, true);
      c.lastContact = now();
      if (!c.socketSnapshotReceived) {
        const auto resumeId = event.value(QStringLiteral("playbackConnectionId")).toString();
        c.playbackConnectionId = roomId(resumeId) ? resumeId : QString{};
        c.socketSnapshotReceived = true;
      }
      c.playbackContinuationUntil = 0;
      c.online = true;
      c.fresh = true;
      c.state = QStringLiteral("Connected");
      emit connectionChanged(key);
      flush(key);
      return;
    }
    if (!c.fresh || revision < previous)
      return;
    if (revision > previous + 1) {
      allowPlaybackContinuation(c);
      c.fresh = false;
      c.online = false;
      refresh(key);
      emit connectionChanged(key);
      return;
    }
    if (type == QStringLiteral("state")) {
      apply(key, data, false);
      c.lastContact = now();
    } else if (type == QStringLiteral("presence")) {
      const auto member = data.value(QStringLiteral("member")).toObject();
      auto members = c.snapshot.value(QStringLiteral("members")).toArray();
      for (int i = 0; i < members.size(); ++i)
        if (members[i].toObject().value(QStringLiteral("id")) == member.value(QStringLiteral("id"))) {
          members[i] = member;
          break;
        }
      c.snapshot.insert(QStringLiteral("members"), members);
      c.lastContact = now();
      emit changed(key);
    }
  } catch (const AppError &e) {
    auto &c = connection(key);
    if (e.code() == QStringLiteral("PROTOCOL_RESPONSE")) {
      c.terminal = true;
      c.online = false;
      c.state = e.message();
      if (c.socket)
        c.socket->close(QWebSocketProtocol::CloseCodeProtocolError);
      emit connectionChanged(key);
    }
    emit error(key, e.code(), e.message(), {});
  }
}
void RoomClient::apply(const QString &key, const QJsonObject &data, bool snapshot) {
  auto &c = connection(key);
  const auto oldQueue = c.snapshot.value(QStringLiteral("queueRevision")).toInteger(-1);
  const bool historyReset = data.contains(QStringLiteral("historyGeneration")) &&
      data.value(QStringLiteral("historyGeneration")).toInteger() !=
          c.snapshot.value(QStringLiteral("historyGeneration")).toInteger();
  if (historyReset)
    ++c.historyEpoch; // Invalidate an in-flight page from before a shared clear.
  if (data.value(QStringLiteral("id")) != c.credential.value(QStringLiteral("roomId")) ||
      !data.value(QStringLiteral("playback")).isObject() ||
      !data.value(QStringLiteral("members")).isArray() ||
      (snapshot && (!data.value(QStringLiteral("entries")).isArray() ||
                    data.value(QStringLiteral("protocol")).toInt() != 2)))
    throw AppError(QStringLiteral("PROTOCOL_RESPONSE"),
                   QStringLiteral("The coordinator sent an incompatible room snapshot. Update the "
                                  "application and coordinator together."));
  if (snapshot) {
    c.snapshot = data;
    c.entryIndexes.clear();
    const auto entries = data.value(QStringLiteral("entries")).toArray();
    for (int i = 0; i < entries.size(); ++i)
      c.entryIndexes.insert(entries[i].toObject().value(QStringLiteral("id")).toString(), i);
    store_.put(QStringLiteral("room-cache"), key, data);
  } else {
    for (auto it = data.begin(); it != data.end(); ++it)
      if (it.key() != QStringLiteral("entries") && it.key() != QStringLiteral("history"))
        c.snapshot.insert(it.key(), it.value());
    if (data.contains(QStringLiteral("entries"))) {
      auto entries = c.snapshot.value(QStringLiteral("entries")).toArray();
      for (auto value : data.value(QStringLiteral("entries")).toArray()) {
        const auto e = value.toObject();
        auto it = c.entryIndexes.find(e.value(QStringLiteral("id")).toString());
        if (it != c.entryIndexes.end())
          entries[it.value()] = e;
      }
      c.snapshot.insert(QStringLiteral("entries"), entries);
    }
    if (data.contains(QStringLiteral("history"))) {
      auto history = c.snapshot.value(QStringLiteral("history")).toArray();
      QSet<QString> known;
      for (auto e : history)
        known.insert(e.toObject().value(QStringLiteral("id")).toString());
      for (auto value : data.value(QStringLiteral("history")).toArray())
        if (!known.contains(value.toObject().value(QStringLiteral("id")).toString()))
          history.prepend(value);
      while (history.size() > 200)
        history.removeLast();
      c.snapshot.insert(QStringLiteral("history"), history);
    }
  }
  if (snapshot || oldQueue != c.snapshot.value(QStringLiteral("queueRevision")).toInteger() ||
      data.contains(QStringLiteral("entries")))
    emit queueChanged(key);
  if (historyReset)
    emit historyLoaded(key, c.snapshot.value(QStringLiteral("history")).toArray(), true);
  emit changed(key);
}
QString RoomClient::command(const QString &key, const QJsonObject &cmd, Preparation preparation,
                            const QJsonObject &expected) {
  auto &c = connection(key);
  if (!connected(key))
    throw AppError(QStringLiteral("ROOM_OFFLINE"),
                   QStringLiteral("Wait for the room to reconnect before changing shared state."));
  const auto op = uuid(), type = cmd.value(QStringLiteral("type")).toString();
  QJsonObject envelope{{QStringLiteral("operationId"), op}, {QStringLiteral("command"), cmd}};
  if ((type.startsWith(QStringLiteral("queue.")) && type != QStringLiteral("queue.identify")) ||
      type.startsWith(QStringLiteral("history.")) || type == QStringLiteral("source.remove"))
    envelope.insert(QStringLiteral("queueRevision"), c.snapshot.value(QStringLiteral("queueRevision")));
  if (type.startsWith(QStringLiteral("playback.")) || type == QStringLiteral("tracks.select"))
    envelope.insert(
        QStringLiteral("generation"),
        c.snapshot.value(QStringLiteral("playback")).toObject().value(QStringLiteral("generation")));
  for (auto it = expected.begin(); it != expected.end(); ++it) {
    if ((it.key() != QStringLiteral("queueRevision") && it.key() != QStringLiteral("generation")) ||
        !it.value().isDouble() || it.value().toDouble() < 0)
      throw AppError(QStringLiteral("EXPECTED_STATE"),
                     QStringLiteral("The edit's original room revision is invalid."));
    envelope.insert(it.key(), it.value());
  }
  int pending = 0;
  for (auto item : store_.find(QStringLiteral("room-command"), QStringLiteral("room"), key))
    if (item.toObject().value(QStringLiteral("state")).toString() == QStringLiteral("pending"))
      ++pending;
  if (pending >= 100)
    throw AppError(QStringLiteral("COMMANDS_PENDING"),
                   QStringLiteral("Wait for pending room changes to finish before adding more."));
  const auto sequence = ++commandSequence_;
  store_.transaction([&] {
    store_.put(QStringLiteral("room-command"), op,
               {{QStringLiteral("id"), op},
                {QStringLiteral("room"), key},
                {QStringLiteral("sequence"), sequence},
                {QStringLiteral("envelope"), envelope},
                {QStringLiteral("baseRevision"), c.snapshot.value(QStringLiteral("revision"))},
                {QStringLiteral("state"), QStringLiteral("pending")}});
    store_.setSetting(QStringLiteral("commandSequence"), sequence);
    if (preparation)
      preparation(op);
  });
  flush(key);
  return op;
}
void RoomClient::flush(const QString &key) {
  auto &c = connection(key);
  if (!connected(key) || c.requesting || now() < c.retryAt)
    return;
  const auto rows = store_.find(QStringLiteral("room-command"), QStringLiteral("room"), key);
  QJsonObject row;
  // Pending commands retain their original envelope, revisions and operation
  // IDs. A reconnect never rebases an old edit onto somebody else's changes.
  for (auto value : rows)
    if (value.toObject().value(QStringLiteral("state")).toString() == QStringLiteral("pending") &&
        (row.isEmpty() || value.toObject().value(QStringLiteral("sequence")).toInteger() <
                              row.value(QStringLiteral("sequence")).toInteger()))
      row = value.toObject();
  if (row.isEmpty())
    return;
  const auto op = row.value(QStringLiteral("id")).toString();
  if (c.snapshot.value(QStringLiteral("revision")).toInteger() -
          row.value(QStringLiteral("baseRevision")).toInteger() >
      10000) {
    auto next = row;
    next.insert(QStringLiteral("state"), QStringLiteral("expired"));
    store_.put(QStringLiteral("room-command"), op, next);
    emit error(key, QStringLiteral("OPERATION_EXPIRED"),
               QStringLiteral("An old pending edit is outside the retry window. Review the current room "
                              "before applying it again."),
               op);
    return;
  }
  const auto envelope = row.value(QStringLiteral("envelope")).toObject();
  c.requesting = true;
  const auto credential = c.credential.value(QStringLiteral("token")).toString();
  request(endpoint(c.credential, QStringLiteral("/commands")), credential.toLatin1(), &envelope,
          [this, key, op, row, credential](QJsonObject ack, int status, QString code, QString message) {
            if (!connections_.contains(key))
              return;
            auto &c = connection(key);
            if (c.credential.value(QStringLiteral("token")).toString() != credential)
              return;
            c.requesting = false;
            try {
              if (code.isEmpty()) {
                auto credentials = c.credential;
                const auto type = row.value(QStringLiteral("envelope"))
                                      .toObject()
                                      .value(QStringLiteral("command"))
                                      .toObject()
                                      .value(QStringLiteral("type"))
                                      .toString();
                if (ack.value(QStringLiteral("secretCurrent")).toBool() &&
                    capability(ack.value(QStringLiteral("secret")).toString()))
                  credentials.insert(type == QStringLiteral("room.rotate-invite")
                                         ? QStringLiteral("invite")
                                         : QStringLiteral("recovery"),
                                     ack.value(QStringLiteral("secret")));
                store_.transaction([&] {
                  store_.put(QStringLiteral("room-private"), key, credentials);
                  store_.remove(QStringLiteral("room-command"), op);
                });
                c.credential = credentials;
                emit changed(key);
                emit operationComplete(key, op);
                if (type == QStringLiteral("room.delete")) {
                  deleted(key);
                  return;
                }
                flush(key);
              } else if (status == 0 || status >= 500 || status == 429) {
                c.retryAt = now() + (status == 429 ? 30000 : 3000);
                emit error(key, code, message, op);
              } else {
                if (code == QStringLiteral("ROOM_NOT_FOUND")) {
                  deleted(key);
                  return;
                }
                auto next = row;
                next.insert(QStringLiteral("state"), QStringLiteral("failed"));
                next.insert(QStringLiteral("error"), code);
                store_.put(QStringLiteral("room-command"), op, next);
                emit error(key, code, message, op);
                if (status == 409)
                  refresh(key);
                flush(key);
              }
            } catch (const AppError &e) {
              emit error(key, e.code(), e.message(), op);
            }
          });
}
void RoomClient::allowPlaybackContinuation(Connection &c) {
  if (c.online && c.fresh && !c.terminal && !c.playbackConnectionId.isEmpty())
    c.playbackContinuationUntil = std::min(now() + reconnectGraceMs, c.lastContact + heartbeatGraceMs);
}
void RoomClient::tick() {
  for (auto &[key, c] : connections_) {
    if (c->socket && c->socket->state() == QAbstractSocket::ConnectedState) {
      if (now() - c->lastContact >= heartbeatGraceMs) {
        c->playbackContinuationUntil = 0;
        c->online = false;
        c->fresh = false;
        c->state = QStringLiteral("Coordinator heartbeat lost. Playback paused.");
        emit connectionChanged(key);
        c->socket->abort();
        continue;
      }
      c->socket->sendTextMessage(
          QString::fromUtf8(QJsonDocument(QJsonObject{{QStringLiteral("type"), QStringLiteral("ping")},
                                                      {QStringLiteral("clientTime"), double(now())}})
                                .toJson(QJsonDocument::Compact)));
      try {
        flush(key);
      } catch (const AppError &e) {
        emit error(key, e.code(), e.message(), {});
      }
    } else if (!c->terminal && now() >= c->retryAt)
      begin(key);
  }
}
void RoomClient::refresh(const QString &key) {
  auto &c = connection(key);
  if (c.refreshing)
    return;
  c.refreshing = true;
  const auto epoch = c.epoch;
  request(endpoint(c.credential), c.credential.value(QStringLiteral("token")).toString().toLatin1(), nullptr,
          [this, key, epoch](QJsonObject data, int status, QString code, QString message) {
            if (!connections_.contains(key))
              return;
            auto &c = connection(key);
            c.refreshing = false;
            if (c.epoch != epoch)
              return;
            if (!code.isEmpty()) {
              if (code == QStringLiteral("ROOM_NOT_FOUND")) {
                deleted(key);
                return;
              }
              if (status == 401 || status == 403 || status == 404 || status == 426) {
                c.terminal = true;
                c.online = false;
                c.fresh = false;
                c.state = message;
                if (c.socket)
                  c.socket->abort();
                emit connectionChanged(key);
              }
              emit error(key, code, message, {});
              return;
            }
            try {
              if (data.value(QStringLiteral("revision")).toInteger() <
                  c.snapshot.value(QStringLiteral("revision")).toInteger())
                return;
              apply(key, data, true);
              c.fresh = true;
              c.online = c.socket && c.socket->state() == QAbstractSocket::ConnectedState;
              if (c.online) {
                c.lastContact = now();
                c.playbackContinuationUntil = 0;
                c.state = QStringLiteral("Connected");
              }
              emit connectionChanged(key);
            } catch (const AppError &e) {
              emit error(key, e.code(), e.message(), {});
            }
          });
}
void RoomClient::sendStatus(const QString &key, const QJsonObject &status) {
  auto &c = connection(key);
  if (!connected(key) || c.socket->bytesToWrite() >= 64 * 1024)
    return;
  auto report = status;
  if (!c.playbackConnectionId.isEmpty() && clockReady(key))
    report.insert(QStringLiteral("reportedAt"), qint64(std::llround(serverNow(key))));
  c.socket->sendTextMessage(QString::fromUtf8(QJsonDocument(report).toJson(QJsonDocument::Compact)));
}
void RoomClient::transferTicket(const QString &key, const QString &peer, quint16 listenPort) {
  auto &c = connection(key);
  const auto epoch = c.epoch;
  const QJsonObject body{{QStringLiteral("peerId"), peer}, {QStringLiteral("listenPort"), int(listenPort)}};
  request(endpoint(c.credential, QStringLiteral("/transfer-ticket")),
          c.credential.value(QStringLiteral("token")).toString().toLatin1(), &body,
          [this, key, peer, epoch](QJsonObject data, int, QString code, QString message) {
            if (!connections_.contains(key) || connection(key).epoch != epoch)
              return;
            if (code.isEmpty())
              emit ticketReady(key, peer, data);
            else
              emit error(key, code, message, {});
          });
}
void RoomClient::history(const QString &key, const QJsonObject &cursor, const QString &search) {
  auto &c = connection(key);
  if (cursor.isEmpty())
    ++c.historyEpoch;
  const auto historyEpoch = c.historyEpoch, connectionEpoch = c.epoch;
  QUrl url = endpoint(c.credential, QStringLiteral("/history"));
  QUrlQuery query;
  if (!cursor.isEmpty()) {
    // The shared contract is Unix milliseconds, including legacy fractional
    // milliseconds. Do not let QJsonValue::toInteger turn a fraction into zero.
    const auto timestamp = cursor.value(QStringLiteral("watchedAt")).toDouble(-1);
    if (!std::isfinite(timestamp) || timestamp < 0 || timestamp > 9007199254740991.0)
      throw AppError(QStringLiteral("HISTORY_CURSOR"), QStringLiteral("The watched-history cursor is invalid. Reload the list."));
    query.addQueryItem(QStringLiteral("beforeTime"), QString::number(qint64(std::trunc(timestamp))));
    query.addQueryItem(QStringLiteral("beforeId"), cursor.value(QStringLiteral("id")).toString());
  }
  if (!search.isEmpty())
    query.addQueryItem(QStringLiteral("search"), search);
  url.setQuery(query);
  request(url, c.credential.value(QStringLiteral("token")).toString().toLatin1(), nullptr,
          [this, key, historyEpoch, connectionEpoch,
           first = cursor.isEmpty()](QJsonObject data, int, QString code, QString message) {
            if (!connections_.contains(key) || connection(key).epoch != connectionEpoch ||
                connection(key).historyEpoch != historyEpoch)
              return;
            if (!code.isEmpty())
              emit error(key, code, message, {});
            else
              emit historyLoaded(key, data.value(QStringLiteral("items")).toArray(), first);
          });
}
void RoomClient::forget(const QString &key) {
  auto &c = connection(key);
  if (c.socket) {
    disconnect(c.socket.get(), nullptr, this, nullptr);
    c.socket->close();
  }
  store_.transaction([&] {
    store_.remove(QStringLiteral("room-private"), key);
    store_.remove(QStringLiteral("room-cache"), key);
    for (auto v : store_.find(QStringLiteral("room-command"), QStringLiteral("room"), key))
      store_.remove(QStringLiteral("room-command"), v.toObject().value(QStringLiteral("id")).toString());
  });
  connections_.erase(key);
  emit roomRemoved(key);
}
void RoomClient::reconnect(const QString &key) {
  auto &c = connection(key);
  allowPlaybackContinuation(c);
  c.terminal = false;
  c.retryAt = 0;
  begin(key);
}
QJsonArray RoomClient::rooms() const {
  QJsonArray rows;
  for (const auto &[key, c] : connections_)
    rows.append(
        QJsonObject{{QStringLiteral("key"), key},
                    {QStringLiteral("name"),
                     c->snapshot.value(QStringLiteral("name")).toString(QStringLiteral("Connecting room…"))},
                    {QStringLiteral("connected"), c->online && c->fresh},
                    {QStringLiteral("state"), c->state}});
  return rows;
}
QJsonObject RoomClient::room(const QString &key) const {
  return connection(key).snapshot;
}
QJsonObject RoomClient::entry(const QString &key, const QString &id) const {
  const auto &c = connection(key);
  const auto index = c.entryIndexes.value(id, -1);
  const auto entries = c.snapshot.value(QStringLiteral("entries")).toArray();
  return index >= 0 && index < entries.size() ? entries[index].toObject() : QJsonObject();
}
QJsonObject RoomClient::credential(const QString &key) const {
  return connection(key).credential;
}
bool RoomClient::connected(const QString &key) const {
  const auto it = connections_.find(key);
  return it != connections_.end() && it->second->online && it->second->fresh;
}
bool RoomClient::canContinuePlayback(const QString &key) const {
  const auto it = connections_.find(key);
  return it != connections_.end() && !it->second->terminal && now() < it->second->playbackContinuationUntil;
}
bool RoomClient::clockReady(const QString &key) const {
  return connection(key).bestRtt < 1e20;
}
QString RoomClient::connectionState(const QString &key) const {
  return connection(key).state;
}
double RoomClient::serverNow(const QString &key) const {
  return now() + connection(key).offset;
}
double RoomClient::timelinePosition(const QString &key) const {
  const auto p = connection(key).snapshot.value(QStringLiteral("playback")).toObject();
  const auto position = std::max(
      0.0,
      p.value(QStringLiteral("position")).toDouble() +
          (p.value(QStringLiteral("paused")).toBool(true)
               ? 0
               : std::max(0.0, serverNow(key) - p.value(QStringLiteral("startsAt"))
                                                    .toDouble(p.value(QStringLiteral("anchor")).toDouble())) /
                     1000 * p.value(QStringLiteral("rate")).toDouble(1)));
  const auto duration =
      entry(key, p.value(QStringLiteral("entryId")).toString()).value(QStringLiteral("duration")).toDouble();
  return duration > 0 ? std::min(position, duration) : position;
}
QString RoomClient::inviteLink(const QString &key, bool recovery) const {
  const auto &c = connection(key);
  const auto secret =
      c.credential.value(recovery ? QStringLiteral("recovery") : QStringLiteral("invite")).toString();
  if (!capability(secret))
    return {};
  const auto digest = QCryptographicHash::hash(secret.toUtf8(), QCryptographicHash::Sha256).toHex();
  const auto version =
      QString::fromLatin1(QCryptographicHash::hash(digest, QCryptographicHash::Sha256).toHex());
  if (c.snapshot.value(recovery ? QStringLiteral("recoveryVersion") : QStringLiteral("inviteVersion")) !=
      version)
    return {};
  QUrl url(c.credential.value(QStringLiteral("server")).toString() + QStringLiteral("/r/") +
           c.credential.value(QStringLiteral("roomId")).toString());
  url.setFragment((recovery ? QStringLiteral("recovery=") : QStringLiteral("invite=")) + secret);
  return url.toString();
}
void RoomClient::deleted(const QString &key) {
  if (!connections_.contains(key))
    return;
  auto &c = connection(key);
  c.terminal = true;
  c.online = false;
  c.fresh = false;
  c.state = QStringLiteral("Room deleted");
  emit connectionChanged(key);
  // Deleting QWebSocket from inside its own message callback is unsafe.
  QTimer::singleShot(0, this, [this, key] {
    if (connections_.contains(key)) {
      try {
        forget(key);
      } catch (const AppError &e) {
        emit error(key, e.code(), e.message(), {});
      }
    }
  });
}
} // namespace wp
