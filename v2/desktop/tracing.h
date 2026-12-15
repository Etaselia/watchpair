#pragma once
#include <QByteArray>
#include <QJsonObject>
#include <memory>

namespace wp {
// A span can cross a Qt callback by value. Copies share its lifetime.
class TraceSpan {
public:
  static TraceSpan start(const char *name, bool client = false, const QByteArray &parent = {},
                         const QByteArray &link = {});
  QByteArray traceparent() const;
  QJsonObject diagnosticFields() const;
  void attribute(const char *key, QJsonValue value) const;
  void error(const char *type) const;
  void end() const;

private:
  struct Data;
  std::shared_ptr<Data> data_;
};

bool tracingEnabled();
void shutdownTracing();
} // namespace wp
