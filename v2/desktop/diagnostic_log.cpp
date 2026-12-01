#include "diagnostic_log.h"
#include <QCoreApplication>
#include <QCryptographicHash>
#include <QDateTime>
#include <QDir>
#include <QFile>
#include <QFileInfo>
#include <QJsonDocument>
#include <QRegularExpression>
#include <QUuid>

namespace wp {
namespace {
constexpr qint64 fileLimit = 1024 * 1024;
const QString fileName = QStringLiteral("/events.jsonl");
const QString previousName = QStringLiteral("/events.previous.jsonl");
const QRegularExpression eventCode(QStringLiteral("^[A-Z][A-Z_0-9]{0,39}$"));
const QRegularExpression uuid(QStringLiteral("^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$"));
const QRegularExpression ref(QStringLiteral("^[a-f0-9]{16}$"));
} // namespace

QString diagnosticRef(const QString &value) {
  if (value.isEmpty())
    return {};
  return QString::fromLatin1(QCryptographicHash::hash(value.toUtf8(), QCryptographicHash::Sha256)
                                 .toHex().left(16));
}

DiagnosticLog::DiagnosticLog(const QString &profile)
    : directory_(profile + QStringLiteral("/logs")), session_(QUuid::createUuid().toString(QUuid::WithoutBraces)) {}

void DiagnosticLog::record(const QString &code, const QString &operation, const QJsonObject &fields) const {
  if (QFileInfo(directory_).isSymLink() || !QDir().mkpath(directory_))
    return;
  QJsonObject event{{QStringLiteral("at"), QDateTime::currentMSecsSinceEpoch()},
                    {QStringLiteral("session"), session_},
                    {QStringLiteral("code"), eventCode.match(code).hasMatch() ? code : QStringLiteral("APP_EVENT")}};
  if (code == QStringLiteral("SESSION_START"))
    event.insert(QStringLiteral("version"), QCoreApplication::applicationVersion());
  if (uuid.match(operation).hasMatch())
    event.insert(QStringLiteral("operation"), operation);
  const auto request = fields.value(QStringLiteral("requestId")).toString();
  if (uuid.match(request).hasMatch())
    event.insert(QStringLiteral("requestId"), request);
  static const QRegularExpression traceId(QStringLiteral("^[a-f0-9]{32}$"));
  const auto trace = fields.value(QStringLiteral("traceId")).toString();
  const auto span = fields.value(QStringLiteral("spanId")).toString();
  if (traceId.match(trace).hasMatch() && ref.match(span).hasMatch()) {
    event.insert(QStringLiteral("traceId"), trace);
    event.insert(QStringLiteral("spanId"), span);
  }
  for (const auto &key : {QStringLiteral("roomRef"), QStringLiteral("sourceRef"), QStringLiteral("transferRef")}) {
    const auto value = fields.value(key).toString();
    if (ref.match(value).hasMatch())
      event.insert(key, value);
  }
  const auto route = fields.value(QStringLiteral("route")).toString();
  if (route == QStringLiteral("coordinator") || route == QStringLiteral("nyaa") ||
      route == QStringLiteral("origin") || route == QStringLiteral("magnet"))
    event.insert(QStringLiteral("route"), route);
  for (const auto &key : {QStringLiteral("httpStatus"), QStringLiteral("networkError"), QStringLiteral("curlCode"),
                          QStringLiteral("tlsVerifyCode"), QStringLiteral("elapsedMs"), QStringLiteral("dnsMs"),
                          QStringLiteral("connectMs"), QStringLiteral("tlsMs"), QStringLiteral("selected"),
                          QStringLiteral("closeCode")}) {
    const auto value = fields.value(key);
    if (value.isDouble())
      event.insert(key, value);
  }
  for (const auto &key : {QStringLiteral("proxy"), QStringLiteral("bound"), QStringLiteral("automatic")}) {
    const auto value = fields.value(key);
    if (value.isBool())
      event.insert(key, value);
  }
  QJsonArray tls;
  for (auto value : fields.value(QStringLiteral("tlsErrors")).toArray()) {
    if (tls.size() >= 16)
      break;
    if (value.isDouble())
      tls.append(value);
  }
  if (!tls.isEmpty())
    event.insert(QStringLiteral("tlsErrors"), tls);
  const auto line = QJsonDocument(event).toJson(QJsonDocument::Compact) + '\n';
  const auto path = directory_ + fileName, previous = directory_ + previousName;
  const QFileInfo current(path), older(previous);
  if (current.isSymLink() || older.isSymLink())
    return;
  if (current.size() + line.size() > fileLimit &&
      ((older.exists() && !QFile::remove(previous)) || !QFile::rename(path, previous)))
    return;
  QFile file(path);
  if (file.open(QIODevice::WriteOnly | QIODevice::Append)) {
#ifndef Q_OS_WIN
    if (!file.setPermissions(QFile::ReadOwner | QFile::WriteOwner))
      return;
#endif
    file.write(line);
  }
}

QJsonArray DiagnosticLog::history() const {
  QJsonArray events;
  if (QFileInfo(directory_).isSymLink())
    return events;
  for (const auto &name : {previousName, fileName}) {
    QFile file(directory_ + name);
    if (QFileInfo(file).isSymLink() || !file.open(QIODevice::ReadOnly) || file.size() > fileLimit)
      continue;
    while (!file.atEnd()) {
      const auto line = file.readLine();
      if (!line.endsWith('\n'))
        break;
      const auto entry = QJsonDocument::fromJson(line);
      if (entry.isObject())
        events.append(entry.object());
    }
  }
  return events;
}
} // namespace wp
