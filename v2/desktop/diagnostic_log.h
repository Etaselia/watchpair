#pragma once
#include <QJsonArray>
#include <QJsonObject>
#include <QString>

namespace wp {
QString diagnosticRef(const QString &value);

class DiagnosticLog final {
public:
  explicit DiagnosticLog(const QString &profile);
  QString directory() const { return directory_; }
  void record(const QString &code, const QString &operation = {}, const QJsonObject &fields = {}) const;
  QJsonArray history() const;

private:
  QString directory_, session_;
};
} // namespace wp
