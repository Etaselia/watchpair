#pragma once
#include "room_client.h"
#include <QDialog>
#include <QTimer>

class QCheckBox;
class QComboBox;
class QDateTimeEdit;
class QLabel;
class QLineEdit;
class QListWidget;
class QProgressBar;
class QPushButton;
class QSpinBox;
class QTabBar;
class QTableWidget;
class QToolButton;

namespace wp::ui {
class SeriesFollowDialog final : public QDialog {
  Q_OBJECT
public:
  explicit SeriesFollowDialog(RoomClient &rooms, QString room, QWidget *parent = nullptr,
                              QJsonObject replacing = {}, QString anchorEntryId = {});
  bool isPending() const { return pending_; }

private:
  void lookup();
  void requestPreview(const QJsonObject &body);
  void acceptPreview(const QJsonObject &result);
  void invalidatePreview();
  void updateActions();
  void submit();
  RoomClient &rooms_;
  const QString room_;
  const QJsonObject replacing_;
  const QString anchorEntryId_;
  QJsonObject draft_;
  QLineEdit *input_;
  QComboBox *catalog_, *release_;
  QPushButton *search_, *confirm_;
  QLabel *catalogLabel_, *releaseLabel_, *feedback_, *summary_;
  QWidget *options_;
  QCheckBox *overrideAir_, *overrideNumber_, *limit_;
  QDateTimeEdit *airtime_;
  QSpinBox *catalogEpisode_, *finalEpisode_;
  bool busy_ = false, pending_ = false;
};

class SeriesManagerDialog final : public QDialog {
  Q_OBJECT
public:
  explicit SeriesManagerDialog(RoomClient &rooms, QString room, QWidget *parent = nullptr);

private:
  void load();
  void applyList(const QJsonObject &result);
  void updateRows(const QJsonArray &items);
  void updateEpisodeView(const QJsonObject &item);
  QJsonObject selected() const;
  void updateActions();
  void action(const QString &name, QJsonObject body = {}, QJsonObject item = {});
  void openFollow(const QJsonObject &replacing = {});
  void editAirtime();
  void editFinale();
  void linkExisting();
  void showActions();
  RoomClient &rooms_;
  const QString room_;
  QJsonArray items_;
  QTabBar *filters_;
  QListWidget *list_, *episodes_;
  QLabel *feedback_, *title_, *airing_, *episodeTitle_, *releaseStatus_, *details_, *rule_, *alternative_;
  QLabel *watchProgress_, *empty_;
  QProgressBar *progress_;
  QWidget *inspector_;
  QPushButton *add_, *refresh_, *check_, *pause_, *approve_, *dismiss_, *remove_, *chooseRelease_;
  QToolButton *more_;
  QTimer timer_;
  quint64 refreshGeneration_ = 0;
  qint64 roomRevision_ = -1;
  bool busy_ = false, loading_ = false, enabled_ = false;
};

class SeasonFollowDialog final : public QDialog {
  Q_OBJECT
public:
  explicit SeasonFollowDialog(RoomClient &rooms, QString room, QWidget *parent = nullptr);

private:
  void load();
  void verifyNext();
  void saveNext();
  void updateActions();
  void reviewCurrent();
  void setRowState(int row, const QString &text);
  RoomClient &rooms_;
  const QString room_;
  QTableWidget *table_;
  QLabel *feedback_;
  QPushButton *review_, *confirm_;
  QList<int> toSave_;
  int verifying_ = 0, saved_ = 0, failed_ = 0;
  bool loading_ = true, saving_ = false;
};
} // namespace wp::ui
